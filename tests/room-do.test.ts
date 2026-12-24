import { describe, expect, it, vi } from "vitest";
import { MapRoomDO } from "../src/room-do.ts";
import { resolvePreset } from "../src/presets.ts";
import type { Env, RoomState } from "../src/types.ts";

interface PendingRow {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  payload_json: string;
  next_retry_at: number;
  attempts: number;
}

interface PendingPing {
  id: string;
  channel_id: string;
  room_id: string;
  spot_index: number;
  user_id: string;
  seated_at: number;
  spot_label: string;
  map_name: string;
  ch: number;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
}

function makeMockDOState() {
  let roomJson: string | null = null;
  let blockedUntil = 0;
  const seen = new Map<string, { reply: string; ok: number; created_at: number }>();
  const pending = new Map<string, PendingRow>();
  const pings = new Map<string, PendingPing>();
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmTime: number | null = null;

  const sql = {
    exec(query: string, ...params: unknown[]) {
      const q = query.trim().replace(/\s+/g, " ").toUpperCase();
      if (q.startsWith("CREATE TABLE")) return { toArray: () => [] };
      if (q.startsWith("SELECT STATE_JSON FROM ROOM")) {
        return { toArray: () => (roomJson ? [{ state_json: roomJson }] : []) };
      }
      if (q.startsWith("INSERT INTO ROOM")) {
        roomJson = String(params[0]);
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT BLOCKED_UNTIL FROM SYNC_META")) {
        return { toArray: () => (blockedUntil > 0 ? [{ blocked_until: blockedUntil }] : []) };
      }
      if (q.startsWith("INSERT INTO SYNC_META")) {
        blockedUntil = Math.max(blockedUntil, Number(params[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT REPLY, OK FROM SEEN_INTERACTIONS")) {
        const row = seen.get(String(params[0]));
        return { toArray: () => (row ? [{ reply: row.reply, ok: row.ok }] : []) };
      }
      if (q.startsWith("INSERT OR REPLACE INTO SEEN_INTERACTIONS")) {
        seen.set(String(params[0]), {
          reply: String(params[1]),
          ok: Number(params[2]),
          created_at: Number(params[3])
        });
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM SEEN_INTERACTIONS")) {
        const cutoff = Number(params[0]);
        for (const [k, v] of seen) {
          if (v.created_at < cutoff) seen.delete(k);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("INSERT INTO PENDING_EDITS")) {
        const msgId = String(params[0]);
        const prev = pending.get(msgId);
        const incomingNext = Number(params[5]);
        const nextRetry = prev ? Math.max(prev.next_retry_at, incomingNext) : incomingNext;
        const attempts = prev && prev.next_retry_at > incomingNext ? prev.attempts : 0;
        pending.set(msgId, {
          message_id: msgId,
          channel_id: String(params[1]),
          room_id: String(params[2]),
          revision: Number(params[3]),
          payload_json: String(params[4]),
          next_retry_at: nextRetry,
          attempts
        });
        return { toArray: () => [] };
      }
      if (q.startsWith("INSERT OR IGNORE INTO PENDING_PINGS")) {
        const id = String(params[0]);
        if (!pings.has(id)) {
          pings.set(id, {
            id,
            channel_id: String(params[1]),
            room_id: String(params[2]),
            spot_index: Number(params[3]),
            user_id: String(params[4]),
            seated_at: Number(params[5]),
            spot_label: String(params[6]),
            map_name: String(params[7]),
            ch: Number(params[8]),
            expires_at: Number(params[9]),
            next_retry_at: Number(params[10]),
            attempts: 0
          });
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT MESSAGE_ID, CHANNEL_ID")) {
        const now = Number(params[0]);
        const due = [...pending.values()]
          .filter((r) => r.next_retry_at <= now)
          .sort((a, b) => a.next_retry_at - b.next_retry_at);
        return { toArray: () => due.map((r) => ({ ...r })) };
      }
      if (q.startsWith("SELECT ID, CHANNEL_ID, ROOM_ID, SPOT_INDEX")) {
        const now = Number(params[0]);
        const due = [...pings.values()]
          .filter((r) => r.next_retry_at <= now)
          .sort((a, b) => a.next_retry_at - b.next_retry_at);
        return { toArray: () => due.map((r) => ({ ...r })) };
      }
      if (q.startsWith("SELECT NEXT_RETRY_AT FROM PENDING_EDITS")) {
        const sorted = [...pending.values()].sort((a, b) => a.next_retry_at - b.next_retry_at);
        return { toArray: () => (sorted[0] ? [{ next_retry_at: sorted[0].next_retry_at }] : []) };
      }
      if (q.startsWith("SELECT NEXT_RETRY_AT FROM PENDING_PINGS")) {
        const sorted = [...pings.values()].sort((a, b) => a.next_retry_at - b.next_retry_at);
        return { toArray: () => (sorted[0] ? [{ next_retry_at: sorted[0].next_retry_at }] : []) };
      }
      if (q.startsWith("DELETE FROM PENDING_EDITS WHERE MESSAGE_ID = ? AND REVISION = ?")) {
        const row = pending.get(String(params[0]));
        if (row && row.revision === Number(params[1])) pending.delete(row.message_id);
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM PENDING_EDITS WHERE MESSAGE_ID = ?")) {
        pending.delete(String(params[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM PENDING_PINGS WHERE ID = ?")) {
        pings.delete(String(params[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("UPDATE PENDING_EDITS SET NEXT_RETRY_AT = MAX(")) {
        const row = pending.get(String(params[1]));
        if (row) row.next_retry_at = Math.max(row.next_retry_at, Number(params[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("UPDATE PENDING_EDITS SET NEXT_RETRY_AT = ?")) {
        const row = pending.get(String(params[2]));
        if (row && row.revision === Number(params[3])) {
          row.next_retry_at = Number(params[0]);
          row.attempts = Number(params[1]);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith("UPDATE PENDING_PINGS SET NEXT_RETRY_AT = MAX(")) {
        const row = pings.get(String(params[1]));
        if (row) row.next_retry_at = Math.max(row.next_retry_at, Number(params[0]));
        return { toArray: () => [] };
      }
      if (q.startsWith("UPDATE PENDING_PINGS SET NEXT_RETRY_AT = ?")) {
        const row = pings.get(String(params[2]));
        if (row) {
          row.next_retry_at = Number(params[0]);
          row.attempts = Number(params[1]);
        }
        return { toArray: () => [] };
      }
      throw new Error(`Unhandled SQL in test shim: ${query}`);
    }
  };

  const ctx = {
    blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    waitUntil: vi.fn((p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    }),
    storage: {
      sql,
      transactionSync: <T>(fn: () => T): T => fn(),
      setAlarm: vi.fn(async (t: number) => {
        alarmTime = t;
      }),
      deleteAlarm: vi.fn(async () => {
        alarmTime = null;
      })
    }
  } as unknown as DurableObjectState;

  return {
    ctx,
    getAlarm: () => alarmTime,
    getPending: () => [...pending.values()],
    getPings: () => [...pings.values()],
    setBlockedUntil: (v: number) => {
      blockedUntil = v;
    },
    getState: () => (roomJson ? (JSON.parse(roomJson) as RoomState) : null),
    setState: (s: RoomState) => {
      roomJson = JSON.stringify(s);
    },
    flushBackground: async () => {
      while (waitUntilPromises.length > 0) {
        const batch = waitUntilPromises.splice(0);
        await Promise.all(batch);
      }
    }
  };
}

function sendCmd(roomDo: MapRoomDO, body: unknown): Promise<{ ok: boolean; reply: string }> {
  return roomDo
    .fetch(
      new Request("https://room.internal/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    )
    .then((r) => r.json() as Promise<{ ok: boolean; reply: string }>);
}

describe("MapRoomDO concurrency, 429 cooldown, durable pings, recovery alarms, and archived threads", () => {
  it("prevents concurrent /map open, caches rejected open, and retries ambiguous 502 with same nonce", async () => {
    const mock = makeMockDOState();
    const postNonces: string[] = [];
    let failFirstPost = true;
    let releasePost!: () => void;
    const postGate = new Promise<void>((r) => {
      releasePost = r;
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { nonce?: string };
        postNonces.push(body.nonce ?? "");
        if (failFirstPost) {
          failFirstPost = false;
          await postGate;
          return new Response("Bad Gateway", { status: 502 });
        }
        return Response.json({ id: "msg-1", attachments: [] });
      }
      return Response.json({ id: "msg-1", attachments: [] });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("pd3")!;
      const base = {
        type: "open" as const,
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 7,
        world: "Windia" as const,
        spots: preset.spots,
        creator: { id: "u1", name: "BabyMilo", avatar: null }
      };

      const p1 = sendCmd(roomDo, { ...base, interactionId: "open-1", roomId: "r1" });
      const p2 = sendCmd(roomDo, { ...base, interactionId: "open-2", roomId: "r2" });
      releasePost();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(false);
      // First open retried ambiguous 502 with the EXACT same nonce ("open-1")
      expect(postNonces).toEqual(["open-1", "open-1"]);

      // Close r1, then replay rejected "open-2" -> must stay cached as rejected!
      await sendCmd(roomDo, { type: "close", interactionId: "cl1", roomId: "r1", actorId: "u1", isMod: false });
      const replay = await sendCmd(roomDo, { ...base, interactionId: "open-2", roomId: "r2" });
      expect(replay.ok).toBe(false);
      expect(mock.getState()?.status).toBe("closed");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces DO-level 429 cooldown across new clicks, arms recovery alarm before PATCH, and delivers durable pings", async () => {
    const mock = makeMockDOState();
    let patchCalls = 0;
    let pingCalls = 0;
    let return429OnPatch = true;
    let return429OnPing = true;
    let releaseFirstPatch!: () => void;
    let holdFirstPatch = true;
    const firstPatchGate = new Promise<void>((r) => {
      releaseFirstPatch = r;
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/messages")) {
        const body = JSON.parse(String(init.body));
        if (typeof body.content === "string") {
          pingCalls += 1;
          if (return429OnPing) {
            return new Response(JSON.stringify({ retry_after: 30 }), { status: 429 });
          }
          return Response.json({ id: "ping-ok" });
        }
        return Response.json({ id: "board-1", attachments: [] });
      }
      if (init?.method === "PATCH") {
        patchCalls += 1;
        if (holdFirstPatch) {
          holdFirstPatch = false;
          await firstPatchGate;
        }
        if (return429OnPatch) {
          return new Response(JSON.stringify({ retry_after: 60 }), { status: 429 });
        }
        return Response.json({ id: "board-1", attachments: [] });
      }
      return Response.json({ id: "board-1" });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("fog")!;

      await sendCmd(roomDo, {
        type: "open",
        interactionId: "o1",
        roomId: "r1",
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 7,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "u1", name: "BabyMilo", avatar: null }
      });

      // Join triggers recovery alarm BEFORE PATCH finishes (between +10s and +20s, NOT 0ms or 24h)
      const beforeJoin = Date.now();
      await sendCmd(roomDo, { type: "join", interactionId: "j1", roomId: "r1", actor: { id: "u2", name: "Aimie", avatar: null } });
      await new Promise((r) => setTimeout(r, 10));
      expect(mock.getAlarm()).not.toBeNull();
      expect(mock.getAlarm()!).toBeGreaterThanOrEqual(beforeJoin + 10_000);
      expect(mock.getAlarm()!).toBeLessThan(Date.now() + 20_000);

      // Release first PATCH -> hits 60s 429 cooldown
      releaseFirstPatch();
      await mock.flushBackground();
      expect(patchCalls).toBe(1);

      // Subsequent clicks during 60s 429 window MUST NOT send ANY PATCHes!
      await sendCmd(roomDo, { type: "join", interactionId: "j2", roomId: "r1", actor: { id: "u3", name: "Cipro", avatar: null } });
      await sendCmd(roomDo, { type: "join", interactionId: "j3", roomId: "r1", actor: { id: "u4", name: "Phynn", avatar: null } });
      await sendCmd(roomDo, { type: "leave", interactionId: "l3", roomId: "r1", actorId: "u3" });
      await sendCmd(roomDo, {
        type: "fill",
        interactionId: "f1",
        roomId: "r1",
        spotIndex: 2,
        actor: { id: "u1", name: "BabyMilo", avatar: null },
        isMod: false
      });
      await mock.flushBackground();
      expect(patchCalls).toBe(1); // ZERO extra PATCHes during 429 cooldown!
      expect(mock.getPings()).toHaveLength(1); // Promotion ping durably queued!

      // Advance past cooldown -> alarm drains board edit, ping hits 429 and stays queued
      mock.setBlockedUntil(0);
      mock.getPending().forEach((e) => (e.next_retry_at = Date.now() - 1));
      mock.getPings().forEach((p) => (p.next_retry_at = Date.now() - 1));
      return429OnPatch = false;
      await roomDo.alarm();
      expect(mock.getPending()).toHaveLength(0);
      expect(pingCalls).toBe(1);
      expect(mock.getPings()).toHaveLength(1);

      // Cooldown clears -> next alarm delivers the durable promotion ping!
      mock.setBlockedUntil(0);
      mock.getPings().forEach((p) => (p.next_retry_at = Date.now() - 1));
      return429OnPing = false;
      await roomDo.alarm();
      expect(pingCalls).toBe(2);
      expect(mock.getPings()).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("unarchives archived threads (50083), preserves closed edit across reopen, and suppresses ping on 404 close", async () => {
    const mock = makeMockDOState();
    let unarchived = false;
    let firstArchivedError = true;
    const edits: Array<{ msgId: string; closed: boolean }> = [];
    const pings: string[] = [];
    let fail404MsgId: string | null = null;
    let msgSeq = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PATCH" && /\/channels\/[^/]+$/.test(url)) {
        unarchived = true;
        return Response.json({ id: "c1", archived: false });
      }
      if (init?.method === "POST" && url.endsWith("/messages")) {
        const body = JSON.parse(String(init.body));
        if (typeof body.content === "string") {
          pings.push(body.content);
          return Response.json({ id: "ping-1" });
        }
        msgSeq += 1;
        return Response.json({ id: `board-${msgSeq}`, attachments: [] });
      }
      if (init?.method === "PATCH") {
        const msgId = url.split("/").pop()!;
        if (firstArchivedError) {
          firstArchivedError = false;
          return new Response(JSON.stringify({ code: 50083, message: "Thread is archived" }), {
            status: 400
          });
        }
        if (fail404MsgId === msgId) {
          return new Response("Unknown Message", { status: 404 });
        }
        edits.push({ msgId, closed: String(init.body).includes("queue has ended") });
        return Response.json({ id: msgId, attachments: [] });
      }
      return Response.json({ id: "board-1" });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("gs2")!;

      await sendCmd(roomDo, {
        type: "open",
        interactionId: "o1",
        roomId: "r1",
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 7,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "u1", name: "BabyMilo", avatar: null }
      });

      await sendCmd(roomDo, { type: "close", interactionId: "cl1", roomId: "r1", actorId: "u1", isMod: false });
      await mock.flushBackground();
      expect(unarchived).toBe(true);
      expect(edits.some((e) => e.msgId === "board-1" && e.closed)).toBe(true);

      // Reopen board-2, fill, queue u4, leave spot 3, then 404 on Fill -> ping suppressed!
      await sendCmd(roomDo, {
        type: "open",
        interactionId: "o2",
        roomId: "r2",
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 8,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "u1", name: "BabyMilo", avatar: null }
      });
      await sendCmd(roomDo, { type: "join", interactionId: "j2", roomId: "r2", actor: { id: "u2", name: "Aimie", avatar: null } });
      await sendCmd(roomDo, { type: "join", interactionId: "j3", roomId: "r2", actor: { id: "u3", name: "Cipro", avatar: null } });
      await sendCmd(roomDo, { type: "join", interactionId: "j4", roomId: "r2", actor: { id: "u4", name: "Phynn", avatar: null } });
      await sendCmd(roomDo, { type: "leave", interactionId: "l3", roomId: "r2", actorId: "u3" });
      await mock.flushBackground();

      fail404MsgId = "board-2";
      await sendCmd(roomDo, {
        type: "fill",
        interactionId: "f1",
        roomId: "r2",
        spotIndex: 2,
        actor: { id: "u1", name: "BabyMilo", avatar: null },
        isMod: false
      });
      await mock.flushBackground();

      expect(mock.getState()?.status).toBe("closed");
      expect(pings).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
