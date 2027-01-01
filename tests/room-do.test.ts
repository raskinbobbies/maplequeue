import { createSqliteState } from "./shims/sqlite-state.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MapRoomDO } from "../src/room-do.ts";
import { resolvePreset } from "../src/presets.ts";
import { createRoom, joinQueue, seatOrMoveUser } from "../src/state.ts";
import { handleWebApiRequest, signWebToken, WEB_TOKEN_TTL_MS } from "../src/web-api.ts";
import type { Env, RoomState } from "../src/types.ts";

interface PendingRow {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  state_json: string | null;
  legacy_payload_json: string | null;
  next_retry_at: number;
  attempts: number;
}

interface LegacyRow {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  payload_json: string;
  next_retry_at: number;
  attempts: number;
}

interface AttachmentRow {
  message_id: string;
  attachment_id: string | null;
  attachment_filename: string | null;
  rendered_visual_revision: number;
  image_retry_after: number;
  updated_at: number;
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

function galleryMessageResponse(id: string, attachmentId: string, filename: string) {
  // Documented Discord Components V2 response shape: top-level attachments is [],
  // while the MediaGallery item carries media.attachment_id!
  return Response.json({
    id,
    attachments: [],
    components: [
      {
        type: 17,
        components: [
          {
            type: 12,
            items: [
              {
                media: {
                  attachment_id: attachmentId,
                  url: `https://cdn.discordapp.com/attachments/1/2/${filename}?ex=1`
                }
              }
            ]
          }
        ]
      }
    ]
  });
}

function makeMockDOState(
  opts: { legacyPendingSchema?: boolean; legacyRows?: LegacyRow[]; initialRoomJson?: string } = {}
) {
  let roomJson: string | null = opts.initialRoomJson ?? null;
  let blockedUntil = 0;
  let pendingUsesLegacy = Boolean(opts.legacyPendingSchema);
  const legacyPendingRows: LegacyRow[] = (opts.legacyRows ?? []).map((r) => ({ ...r }));
  const seen = new Map<string, { reply: string; ok: number; created_at: number }>();
  const pending = new Map<string, PendingRow>();
  const attachments = new Map<string, AttachmentRow>();
  const pings = new Map<string, PendingPing>();
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmTime: number | null = null;

  const sql = {
    exec(query: string, ...params: unknown[]) {
      const q = query.trim().replace(/\s+/g, " ").toUpperCase();
      // Directory claim renewal is exercised against real SQLite in room-code.test.ts
      if (q.includes("DIRECTORY_CLAIM")) return { toArray: () => [] };
      // Offer expiry pings are exercised against real SQLite in offer-expiry.test.ts
      if (
        q.includes("PENDING_EXPIRY_PINGS") ||
        q.includes("PENDING_LEADER_PINGS") ||
        q.includes("PENDING_COVER_PINGS") ||
        q.includes("PENDING_DELETES")
      ) {
        return { toArray: () => [] };
      }
      if (q.startsWith("PRAGMA TABLE_INFO(PENDING_EDITS)")) {
        return {
          toArray: () =>
            pendingUsesLegacy
              ? [{ name: "message_id" }, { name: "payload_json" }]
              : [{ name: "message_id" }, { name: "state_json" }, { name: "legacy_payload_json" }]
        };
      }
      if (q.startsWith("SELECT MESSAGE_ID, CHANNEL_ID, ROOM_ID, REVISION, PAYLOAD_JSON")) {
        return { toArray: () => legacyPendingRows.map((r) => ({ ...r })) };
      }
      if (q.startsWith("DROP TABLE PENDING_EDITS")) {
        pendingUsesLegacy = false;
        pending.clear();
        return { toArray: () => [] };
      }
      if (q.startsWith("PRAGMA TABLE_INFO(MESSAGE_ATTACHMENTS)")) {
        return {
          toArray: () => [{ name: "message_id" }, { name: "image_retry_after" }]
        };
      }
      if (q.startsWith("PRAGMA TABLE_INFO(USER_PROFILES)")) {
        return {
          toArray: () => [{ name: "user_id" }, { name: "verified" }, { name: "verified_at" }]
        };
      }
      if (q.startsWith("ALTER TABLE")) {
        return { toArray: () => [] };
      }
      if (q.startsWith("CREATE TABLE")) return { toArray: () => [] };
      if (q.startsWith("SELECT STATE_JSON FROM ROOM")) {
        return { toArray: () => (roomJson ? [{ state_json: roomJson }] : []) };
      }
      if (q.startsWith("INSERT INTO ROOM")) {
        roomJson = String(params[0]);
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT MESSAGE_ID, ATTACHMENT_ID")) {
        const row = attachments.get(String(params[0]));
        return { toArray: () => (row ? [{ ...row }] : []) };
      }
      if (q.startsWith("INSERT INTO MESSAGE_ATTACHMENTS")) {
        const row: AttachmentRow = {
          message_id: String(params[0]),
          attachment_id: params[1] === null ? null : String(params[1]),
          attachment_filename: params[2] === null ? null : String(params[2]),
          rendered_visual_revision: Number(params[3]),
          image_retry_after: Number(params[4]),
          updated_at: Number(params[5])
        };
        attachments.set(row.message_id, row);
        return { toArray: () => [] };
      }
      if (q.startsWith("DELETE FROM MESSAGE_ATTACHMENTS")) {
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
        if (pendingUsesLegacy) throw new Error("table pending_edits has no column named state_json");
        const msgId = String(params[0]);
        if (q.includes("VALUES (?, ?, ?, ?, NULL, ?, ?, ?)")) {
          pending.set(msgId, {
            message_id: msgId,
            channel_id: String(params[1]),
            room_id: String(params[2]),
            revision: Number(params[3]),
            state_json: null,
            legacy_payload_json: String(params[4]),
            next_retry_at: Number(params[5]),
            attempts: Number(params[6])
          });
          return { toArray: () => [] };
        }
        const prev = pending.get(msgId);
        const incomingNext = Number(params[5]);
        const nextRetry = prev ? Math.max(prev.next_retry_at, incomingNext) : incomingNext;
        const attempts = prev && prev.next_retry_at > incomingNext ? prev.attempts : 0;
        pending.set(msgId, {
          message_id: msgId,
          channel_id: String(params[1]),
          room_id: String(params[2]),
          revision: Number(params[3]),
          state_json: String(params[4]),
          legacy_payload_json: null,
          next_retry_at: nextRetry,
          attempts
        });
        return { toArray: () => [] };
      }
      if (q.startsWith("SELECT REVISION FROM PENDING_EDITS")) {
        const row = pending.get(String(params[0]));
        return { toArray: () => (row ? [{ revision: row.revision }] : []) };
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
      // Verified IGN storage is exercised against real SQLite below
      if (q.includes("VERIFIED_IGN")) return { toArray: () => [] };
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
    getAttachment: (msgId: string) => attachments.get(msgId) ?? null,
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

function readRequestBodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof FormData) return String(body.get("payload_json") ?? "");
  return "";
}

describe("MapRoomDO lifecycle, migration, Components V2 attachments, and fallbacks", () => {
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
        const body = JSON.parse(readRequestBodyText(init.body)) as { nonce?: string };
        postNonces.push(body.nonce ?? "");
        if (failFirstPost) {
          failFirstPost = false;
          await postGate;
          return new Response("Bad Gateway", { status: 502 });
        }
        return galleryMessageResponse("msg-1", "gal-1", "map-r1.png");
      }
      return galleryMessageResponse("msg-1", "gal-1", "map-r1.png");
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
      expect(postNonces).toEqual(["open-1", "open-1"]);
      expect(mock.getAttachment("msg-1")?.attachment_id).toBe("gal-1");

      await sendCmd(roomDo, { type: "close", interactionId: "cl1", roomId: "r1", actorId: "u1", isMod: false });
      const replay = await sendCmd(roomDo, { ...base, interactionId: "open-2", roomId: "r2" });
      expect(replay.ok).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("upgrades active one-day rooms from their last activity and leaves closed deadlines alone", () => {
    const day = 86_400_000;
    const now = Date.now() - day;
    const preset = resolvePreset("pd3")!;
    const old = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", ch: 1, world: "Windia", now,
      mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, spots: preset.spots,
      creator: { id: "lead", name: "Leader", avatar: null }
    });
    for (const status of ["active", "closed"]) {
      const mock = makeMockDOState({ initialRoomJson: JSON.stringify({ ...old, status, expiresAt: now + day }) });
      new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "test" } as Env);
      const deadline = now + (status === "active" ? 7 : 1) * day;
      expect(mock.getState()).toMatchObject({ status, updatedAt: now, expiresAt: deadline });
      expect(mock.getAlarm()).toBe(deadline);
    }
  });

  it("migrates legacy PR 1 schema preserving historical pending edits while skipping dormant closed rooms", async () => {
    const legacyPr1Room = {
      roomId: "pr1-room",
      guildId: "g1",
      channelId: "c1",
      messageId: "pr1-msg",
      mapSlug: "pd3",
      mapName: "Perilous Descent III",
      shortName: "PD3",
      ch: 7,
      world: "Windia",
      leaderId: "u1",
      spots: [{ index: 0, label: "Top", x: 0.5, y: 0.3, occupant: { id: "u1", name: "Milo", avatar: null }, seatedAt: 1000 }],
      queue: [],
      status: "active",
      revision: 3,
      visualRevision: 2,
      lastAttachmentId: null,
      lastAttachmentFilename: null,
      createdAt: 1000,
      updatedAt: 1000,
      expiresAt: Date.now() + 86_400_000
    };

    const mock = makeMockDOState({
      legacyPendingSchema: true,
      legacyRows: [
        {
          message_id: "older-closed-msg",
          channel_id: "c1",
          room_id: "older-room",
          revision: 9,
          payload_json: JSON.stringify({ flags: 32768, components: [], allowed_mentions: { parse: [] } }),
          next_retry_at: Date.now() - 100,
          attempts: 1
        }
      ],
      initialRoomJson: JSON.stringify(legacyPr1Room)
    });
    const patchedMsgIds: string[] = [];
    let sawMultipart = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const msgId = String(input).split("/").pop()!;
      if (init?.method === "PATCH") {
        patchedMsgIds.push(msgId);
        if (init.body instanceof FormData) sawMultipart = true;
        return galleryMessageResponse(msgId, "gal-migrated", "map-r2.png");
      }
      return galleryMessageResponse(msgId, "gal-migrated", "map-r2.png");
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      // Both the historical legacy row AND the active PR 1 room are preserved!
      expect(mock.getPending()).toHaveLength(2);
      await roomDo.alarm();
      expect(patchedMsgIds).toContain("older-closed-msg");
      expect(patchedMsgIds).toContain("pr1-msg");
      expect(sawMultipart).toBe(true);
      expect(mock.getState()?.lastRenderedVisualRevision).toBe(2);

      // Dormant closed room with 0 legacy pending rows must NOT be re-enqueued on migration
      const dormant = makeMockDOState({
        legacyPendingSchema: true,
        legacyRows: [],
        initialRoomJson: JSON.stringify({ ...legacyPr1Room, status: "closed" })
      });
      new MapRoomDO(dormant.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      expect(dormant.getPending()).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("extracts Components V2 media.attachment_id, preserves it on a non-visual JSON PATCH, and falls back to text-only on 4xx image error", async () => {
    const mock = makeMockDOState();
    const patches: Array<{ multipart: boolean; payload: Record<string, unknown> }> = [];
    let failNextImagePatch = false;
    let attSeq = 0;
    let lastPostMultipart = false;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        lastPostMultipart = init.body instanceof FormData;
        attSeq += 1;
        return galleryMessageResponse("board-v1", `gal-${attSeq}`, "map-r1.png");
      }
      if (init?.method === "PATCH") {
        const isMultipart = init.body instanceof FormData;
        const payload = JSON.parse(readRequestBodyText(init.body)) as Record<string, unknown>;
        patches.push({ multipart: isMultipart, payload });
        if (failNextImagePatch && isMultipart) {
          failNextImagePatch = false;
          return new Response(JSON.stringify({ code: 50013, message: "Missing Attach Files" }), {
            status: 403
          });
        }
        if (isMultipart) {
          attSeq += 1;
          const fname = ((payload.attachments as Array<{ filename?: string }>)?.[0]?.filename) ?? "map.png";
          return galleryMessageResponse("board-v1", `gal-${attSeq}`, fname);
        }
        return Response.json({ id: "board-v1", attachments: [], components: [] });
      }
      return Response.json({ id: "board-v1" });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("sleepy3")!;

      await sendCmd(roomDo, {
        type: "open",
        interactionId: "ov1",
        roomId: "rv1",
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 7,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "u1", name: "Lead", avatar: null }
      });
      expect(mock.getAttachment("board-v1")?.attachment_id).toBe("gal-1");

      // Waitlist #1..#8
      for (let i = 2; i <= 9; i++) {
        await sendCmd(roomDo, {
          type: "join",
          interactionId: `jv-${i}`,
          roomId: "rv1",
          actor: { id: `u${i}`, name: `P${i}`, avatar: null }
        });
      }
      await mock.flushBackground();
      const latestAttId = mock.getAttachment("board-v1")?.attachment_id;
      const latestFilename = mock.getAttachment("board-v1")?.attachment_filename;
      expect(latestAttId).toBeTruthy();

      // A channel edit skips PNG render -> JSON-only PATCH referencing exact media.attachment_id & gallery filename!
      patches.length = 0;
      await sendCmd(roomDo, {
        type: "edit_ch",
        interactionId: "ev-ch",
        roomId: "rv1",
        newCh: 8,
        actorId: "u1",
        isMod: false
      });
      await mock.flushBackground();
      expect(patches).toHaveLength(1);
      expect(patches[0]?.multipart).toBe(false);
      expect(patches[0]?.payload.attachments).toEqual([{ id: latestAttId, filename: latestFilename }]);
      expect(JSON.stringify(patches[0]?.payload.components)).toContain(`attachment://${latestFilename}`);

      // Simulate 403 Missing Attach Files on visual update -> retries once text-only with attachments: []!
      patches.length = 0;
      failNextImagePatch = true;
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      await sendCmd(roomDo, {
        type: "leave",
        interactionId: "lv-3",
        roomId: "rv1",
        actorId: "u3"
      });
      await mock.flushBackground();
      expect(patches).toHaveLength(2);
      expect(patches[0]?.multipart).toBe(true);
      expect(patches[1]?.multipart).toBe(false);
      expect(patches[1]?.payload.attachments).toEqual([]);
      expect(mock.getPending()).toHaveLength(0);
      expect(errorLog).toHaveBeenCalledWith("Discord image upload rejected; falling back to text-only:", {
        status: 403,
        discordCode: 50013,
        body: JSON.stringify({ code: 50013, message: "Missing Attach Files" })
      });
      errorLog.mockRestore();

      // Bump retries the upload at once instead of waiting out the image cooldown
      expect(mock.getAttachment("board-v1")?.image_retry_after).toBeGreaterThan(Date.now());
      lastPostMultipart = false;
      await sendCmd(roomDo, {
        type: "bump",
        interactionId: "bv-1",
        roomId: "rv1",
        actorId: "u1",
        isMod: false
      });
      await mock.flushBackground();
      expect(lastPostMultipart).toBe(true);
      expect(mock.getAttachment("board-v1")?.image_retry_after).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces DO-level 429 cooldown, recovery alarm bounds, durable pings, and per-message attachment tracking across close/reopen", async () => {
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
        const body = JSON.parse(readRequestBodyText(init.body));
        if (typeof body.content === "string") {
          pingCalls += 1;
          if (return429OnPing) {
            return new Response(JSON.stringify({ retry_after: 30 }), { status: 429 });
          }
          return Response.json({ id: "ping-ok" });
        }
        return galleryMessageResponse("board-1", "gal-1", "map-r1.png");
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
        return galleryMessageResponse("board-1", "gal-2", "map-r2.png");
      }
      return Response.json({ id: "board-1" });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("sleepy3")!;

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

      const beforeJoin = Date.now();
      await sendCmd(roomDo, { type: "join", interactionId: "j1", roomId: "r1", actor: { id: "u2", name: "Aimie", avatar: null } });
      await new Promise((r) => setTimeout(r, 10));
      expect(mock.getAlarm()).not.toBeNull();
      expect(mock.getAlarm()!).toBeGreaterThanOrEqual(beforeJoin + 10_000);
      expect(mock.getAlarm()!).toBeLessThan(Date.now() + 20_000);

      releaseFirstPatch();
      await mock.flushBackground();
      expect(patchCalls).toBe(1);

      // Clicks during 60s 429 cooldown send ZERO PATCHes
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
      expect(patchCalls).toBe(1);
      expect(mock.getPings()).toHaveLength(1);

      // Advance past cooldown -> ping runs first, hits 429 and sets cooldown; board edit waits cleanly
      mock.setBlockedUntil(0);
      mock.getPending().forEach((e) => (e.next_retry_at = Date.now() - 1));
      mock.getPings().forEach((p) => (p.next_retry_at = Date.now() - 1));
      return429OnPatch = false;
      await roomDo.alarm();
      expect(pingCalls).toBe(1);
      expect(mock.getPings()).toHaveLength(1);
      expect(mock.getPending()).toHaveLength(1);

      // Cooldown clears -> alarm delivers durable offer ping AND sticky-reposts board below it
      mock.setBlockedUntil(0);
      mock.getPending().forEach((e) => (e.next_retry_at = Date.now() - 1));
      mock.getPings().forEach((p) => (p.next_retry_at = Date.now() - 1));
      return429OnPing = false;
      await roomDo.alarm();
      expect(pingCalls).toBe(2);
      expect(mock.getPings()).toHaveLength(0);
      expect(mock.getPending()).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("tracks per-message attachments across delayed PATCH + close + reopen, unarchives 50083, and falls back on POST 413", async () => {
    const mock = makeMockDOState();
    let releaseFirstPatch!: () => void;
    let holdFirstPatch = true;
    const firstPatchGate = new Promise<void>((r) => {
      releaseFirstPatch = r;
    });
    let unarchived = false;
    let trigger50083Once = false;
    let trigger413Once = false;
    let postSeq = 0;
    const patches: Array<{ msgId: string; multipart: boolean; payload: Record<string, unknown> }> = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PATCH" && /\/channels\/[^/]+$/.test(url)) {
        unarchived = true;
        return Response.json({ id: "c1", archived: false });
      }
      if (init?.method === "POST" && url.endsWith("/messages")) {
        if (trigger413Once && init.body instanceof FormData) {
          trigger413Once = false;
          return new Response("Payload Too Large", { status: 413 });
        }
        postSeq += 1;
        return init.body instanceof FormData
          ? galleryMessageResponse(`board-${postSeq}`, `gal-open-${postSeq}`, "map-r1.png")
          : Response.json({ id: `board-${postSeq}`, attachments: [], components: [] });
      }
      if (init?.method === "PATCH") {
        const msgId = url.split("/").pop()!;
        if (holdFirstPatch && msgId === "board-1") {
          holdFirstPatch = false;
          await firstPatchGate;
        }
        if (trigger50083Once) {
          trigger50083Once = false;
          return new Response(JSON.stringify({ code: 50083, message: "Thread archived" }), { status: 400 });
        }
        const isMultipart = init.body instanceof FormData;
        const payload = JSON.parse(readRequestBodyText(init.body)) as Record<string, unknown>;
        patches.push({ msgId, multipart: isMultipart, payload });
        return isMultipart
          ? galleryMessageResponse(msgId, `gal-updated-${msgId}`, "map-r2.png")
          : Response.json({ id: msgId, attachments: [], components: [] });
      }
      return Response.json({ id: "board-1" });
    }) as unknown as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
      const preset = resolvePreset("dv2")!;

      // Open board-1 (gal-open-1)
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
        creator: { id: "u1", name: "Lead", avatar: null }
      });

      // Start visual PATCH on board-1 (held on firstPatchGate)
      await sendCmd(roomDo, {
        type: "join",
        interactionId: "j1",
        roomId: "r1",
        actor: { id: "u2", name: "Aimie", avatar: null }
      });
      await new Promise((r) => setTimeout(r, 25));

      // While board-1's multipart PATCH is in flight: close r1 AND open r2 (board-2)!
      await sendCmd(roomDo, { type: "close", interactionId: "cl1", roomId: "r1", actorId: "u1", isMod: false });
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
        creator: { id: "u1", name: "Lead", avatar: null }
      });

      releaseFirstPatch();
      await mock.flushBackground();

      // board-1's updated attachment ID (gal-updated-board-1) was preserved per message_id,
      // so board-1's closed edit referenced gal-updated-board-1 (NOT stale gal-open-1)!
      const board1Close = patches.find(
        (p) => p.msgId === "board-1" && JSON.stringify(p.payload.components).includes("queue has ended")
      );
      expect(board1Close).toBeDefined();
      expect(board1Close?.payload.attachments).toEqual([
        { id: "gal-updated-board-1", filename: "map-r2.png" }
      ]);

      // Archived thread 50083 recovery on close + HTTP 413 POST fallback to text-only
      trigger50083Once = true;
      await sendCmd(roomDo, { type: "close", interactionId: "cl2", roomId: "r2", actorId: "u1", isMod: false });
      await mock.flushBackground();
      expect(unarchived).toBe(true);

      trigger413Once = true;
      const open413 = await sendCmd(roomDo, {
        type: "open",
        interactionId: "o3",
        roomId: "r3",
        guildId: "g1",
        channelId: "c1",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 9,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "u1", name: "Lead", avatar: null }
      });
      expect(open413.ok).toBe(true);
      expect(mock.getState()?.lastAttachmentId).toBeNull();
      expect(mock.getAttachment("board-3")?.image_retry_after).toBeGreaterThan(Date.now());

      // Subsequent edits on board-3 (opened without Attach Files / after 413) skip image uploads during cooldown!
      patches.length = 0;
      await sendCmd(roomDo, {
        type: "join",
        interactionId: "j-noimg-1",
        roomId: "r3",
        actor: { id: "u2", name: "Aimie", avatar: null }
      });
      await sendCmd(roomDo, {
        type: "edit_ch",
        interactionId: "ch-noimg-1",
        roomId: "r3",
        newCh: 11,
        actorId: "u1",
        isMod: false
      });
      await mock.flushBackground();
      expect(patches.length).toBeGreaterThanOrEqual(1);
      expect(patches.every((p) => !p.multipart)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("attaches an active web room to Discord, rejects double-attach, and syncs subsequent edits without pinging non-snowflake web users", async () => {
    const preset = resolvePreset("rotting2")!;
    const mock = makeMockDOState();

    const posts: Array<{ channelId: string; content: string }> = [];
    const patches: Array<{ msgId: string; body: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/messages/") && method === "PATCH") {
        const msgId = url.split("/messages/")[1] ?? "";
        const body = typeof init?.body === "string" ? init.body : "multipart";
        patches.push({ msgId, body });
        return Response.json({ id: msgId, attachments: [], components: [] });
      }
      if (url.endsWith("/messages") && method === "POST") {
        const channelId = url.split("/channels/")[1]?.split("/messages")[0] ?? "";
        const content = typeof init?.body === "string" ? init.body : "multipart";
        posts.push({ channelId, content });
        return Response.json({ id: `attached-msg-${posts.length}`, attachments: [], components: [] });
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "test-token" } as Env);
      const openWeb = await sendCmd(roomDo, {
        type: "open_web",
        interactionId: "webopen:ab12cd34",
        roomId: "w_ab12cd34",
        webCode: "ab12cd34",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 15,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "web_leader1", name: "RaskinRobbi", ign: "RaskinRobbi", avatar: null }
      });
      expect(openWeb.ok).toBe(true);
      expect(mock.getState()?.messageId).toBeNull();

      const attached = await sendCmd(roomDo, {
        type: "attach_discord",
        interactionId: "attach-1",
        guildId: "g-999",
        channelId: "ch-888",
        canAttachFiles: false
      });
      expect(attached.ok).toBe(true);
      expect(posts.length).toBe(1);
      expect(posts[0]?.channelId).toBe("ch-888");
      expect(mock.getState()?.discordLinked).toBe(true);
      expect(mock.getState()?.source).toBe("web");
      expect(mock.getState()?.messageId).toBe("attached-msg-1");

      // Double-attach rejected cleanly
      const secondAttach = await sendCmd(roomDo, {
        type: "attach_discord",
        interactionId: "attach-2",
        guildId: "g-777",
        channelId: "ch-666",
        canAttachFiles: false
      });
      expect(secondAttach.ok).toBe(false);
      expect(secondAttach.reply).toContain("already synced");

      // Subsequent web mutations sync to Discord card, and offering a spot to a web_ user does NOT emit a broken Discord ping
      await sendCmd(roomDo, {
        type: "join",
        interactionId: "web-join-2",
        roomId: "w_ab12cd34",
        actor: { id: "web_waiter2", name: "MapleBuddy", ign: "MapleBuddy", avatar: null }
      });
      await sendCmd(roomDo, {
        type: "fill",
        interactionId: "web-fill-2",
        roomId: "w_ab12cd34",
        spotIndex: 1,
        targetUserId: "web_waiter2",
        actor: { id: "web_leader1", name: "RaskinRobbi", ign: "RaskinRobbi", avatar: null },
        isMod: false
      });
      await mock.flushBackground();
      expect(patches.some((p) => p.msgId === "attached-msg-1")).toBe(true);
      // Posts a clean text notification for the web player (no broken <@web_waiter2> mention) plus sticky board repost
      expect(posts.some((p) => p.content.includes("**MapleBuddy** your spot is up on"))).toBe(true);
      expect(posts.some((p) => p.content.includes("<@web_"))).toBe(false);

      // Offering to a Discord snowflake user DOES send a Discord ping!
      await sendCmd(roomDo, {
        type: "join",
        interactionId: "dc-join-3",
        roomId: "w_ab12cd34",
        actor: { id: "123456789012345678", name: "DiscordPal", ign: "DiscordPal", avatar: null }
      });
      await sendCmd(roomDo, {
        type: "fill",
        interactionId: "dc-fill-3",
        roomId: "w_ab12cd34",
        spotIndex: 2,
        targetUserId: "123456789012345678",
        actor: { id: "web_leader1", name: "RaskinRobbi", ign: "RaskinRobbi", avatar: null },
        isMod: false
      });
      await mock.flushBackground();
      expect(posts.some((p) => p.content.includes("<@123456789012345678>"))).toBe(true);
      expect(posts.some((p) => p.content.includes("<@web_waiter2>"))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("serializes the first /ws frame with opaque aliases (H1/M3) and purges seen_interactions after 24h closed (M4)", async () => {
    const preset = resolvePreset("rotting2")!;
    const mock = makeMockDOState();
    const sentFrames: string[] = [];

    const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const origResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = {};
      1 = { send: (msg: string) => sentFrames.push(msg), close: () => {} };
    };
    (mock.ctx as unknown as { acceptWebSocket: (ws: unknown) => void }).acceptWebSocket = () => {};

    try {
      const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "test-token" } as Env);
      await sendCmd(roomDo, {
        type: "open_web",
        interactionId: "ws-open-1",
        roomId: "w_ws001122",
        webCode: "ws001122",
        mapSlug: preset.slug,
        mapName: preset.name,
        shortName: preset.shortName,
        ch: 7,
        world: "Windia",
        spots: preset.spots,
        creator: { id: "web_secret_leader", name: "RaskinRobbi", ign: "RaskinRobbi", avatar: null }
      });

      // Mock Response to allow status 101 in Node/Vitest
      (globalThis as unknown as { Response: unknown }).Response = class {
        status: number;
        constructor(_body: unknown, init?: { status?: number }) {
          this.status = init?.status ?? 200;
        }
      };
      const wsRes = await roomDo.fetch(
        new Request("https://room.internal/ws", { headers: { Upgrade: "websocket" } })
      );
      expect(wsRes.status).toBe(101);
      expect(sentFrames.length).toBe(1);
      const frame = JSON.parse(sentFrames[0]!) as { type: string; state: Record<string, unknown> };
      expect(frame.type).toBe("state");
      expect(frame.state.leaderId).toMatch(/^p_[0-9a-f]{16}$/);
      expect(frame.state.guildId).toBe("");
      expect(frame.state.channelId).toBe("");
      expect(frame.state.publicSalt).toBeUndefined();
      expect(frame.state.publicAliases).toBeUndefined();
      expect(sentFrames[0]).not.toContain("web_secret_leader");
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
      globalThis.Response = origResponse;
    }
  });

  it("keeps POST, GET, and WebSocket opaque aliases identical across host, joiners, and signed-in visitors (R1/R2)", async () => {
    const sockets: Array<{ send: (msg: string) => void; close: () => void }> = [];
    const frames: string[] = [];
    const directory = new Map<string, Record<string, unknown>>();
    const doInstances = new Map<string, MapRoomDO>();

    const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const origResponse = globalThis.Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = {};
      1 = {
        send: (msg: string) => frames.push(msg),
        close: () => {}
      };
    };

    const getOrCreateDo = (name: string): MapRoomDO => {
      let inst = doInstances.get(name);
      if (!inst) {
        const mock = makeMockDOState();
        (mock.ctx as unknown as { acceptWebSocket: (ws: { send: (msg: string) => void; close: () => void }) => void }).acceptWebSocket = (ws) => {
          sockets.push(ws);
        };
        (mock.ctx as unknown as { getWebSockets: () => typeof sockets }).getWebSockets = () => sockets;
        inst = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "test-secret" } as Env);
        doInstances.set(name, inst);
      }
      return inst;
    };

    const env = {
      DISCORD_BOT_TOKEN: "test-secret",
      DISCORD_PUBLIC_KEY: "00".repeat(32),
      DISCORD_APPLICATION_ID: "app-1",
      MAP_ROOMS: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: (id: DurableObjectId) => {
          const name = String(id);
          if (name === "global:web_directory") {
            return {
              fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
                if (u.pathname === "/directory") {
                  if (init?.method === "PUT") {
                    const entry = JSON.parse(String(init.body)) as { code: string };
                    directory.set(entry.code, entry);
                    return Response.json({ ok: true });
                  }
                  const code = u.searchParams.get("code");
                  return Response.json({ entry: code ? directory.get(code) ?? null : null });
                }
                if (u.pathname === "/verified-ign") {
                  return Response.json({ record: null });
                }
                return Response.json({ ok: true });
              }
            } as unknown as DurableObjectStub;
          }
          const inst = getOrCreateDo(name);
          return {
            fetch: (input: RequestInfo | URL, init?: RequestInit) => {
              const req = input instanceof Request ? input : new Request(String(input), init);
              return inst.fetch(req);
            }
          } as unknown as DurableObjectStub;
        }
      }
    } as unknown as Env;

    try {
      // 1. Host creates a web room through real handleWebApiRequest + real MapRoomDO
      const createReq = new Request("https://queue.maplelounge.app/api/web/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mapSlug: "rotting2",
          ch: 7,
          world: "Windia",
          creator: { id: "web_host_real", ign: "HostChar" }
        })
      });
      const createRes = await handleWebApiRequest(createReq, new URL(createReq.url), env);
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        code: string;
        userId: string;
        leaderToken: string;
        state: RoomState;
      };
      expect(created.userId).toBe(created.state.leaderId);

      // 2. Open WebSocket and verify initial frame leaderId matches CREATE response (R1)
      (globalThis as unknown as { Response: unknown }).Response = class {
        status: number;
        constructor(_b: unknown, init?: { status?: number }) {
          this.status = init?.status ?? 200;
        }
      };
      const wsReq = new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/ws`, {
        headers: { Upgrade: "websocket" }
      });
      const wsRes = await handleWebApiRequest(wsReq, new URL(wsReq.url), env);
      expect(wsRes.status).toBe(101);
      (globalThis as unknown as { Response: unknown }).Response = origResponse;

      const initWsState = (JSON.parse(frames[0]!) as { state: RoomState }).state;
      expect(initWsState.leaderId).toBe(created.userId);

      // 3. Second player joins via POST /action -> response userId matches broadcast WS queue[0].user.id & leader stays identical (R1)
      const joinReq = new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "join",
          actor: { id: "web_joiner_real", ign: "JoinChar" },
          preferredSpots: [1]
        })
      });
      const joinRes = await handleWebApiRequest(joinReq, new URL(joinReq.url), env);
      expect(joinRes.status).toBe(200);
      const joined = (await joinRes.json()) as { userId: string; state: RoomState };
      const afterJoinWs = (JSON.parse(frames[frames.length - 1]!) as { state: RoomState }).state;
      expect(joined.userId).toBe(joined.state.queue[0]?.user.id);
      expect(afterJoinWs.queue[0]?.user.id).toBe(joined.userId);
      expect(afterJoinWs.leaderId).toBe(created.userId);

      // 4. Signed-in Discord visitor who hasn't joined yet gets the SAME userId across repeated GETs AND after joining from Discord (R2)
      const visitorTok = await signWebToken(
        {
          code: created.code,
          doName: `web:${created.code}`,
          r: created.state.roomId,
          u: "998877665544332211",
          name: "DcVisitor",
          ign: "DcVisitor",
          m: 0,
          exp: Date.now() + WEB_TOKEN_TTL_MS
        },
        "test-secret"
      );
      const get1 = await handleWebApiRequest(
        new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}`, {
          headers: { Authorization: `Bearer ${visitorTok}` }
        }),
        new URL(`https://queue.maplelounge.app/api/web/rooms/${created.code}`),
        env
      );
      const g1Json = (await get1.json()) as { userId: string };
      const get2 = await handleWebApiRequest(
        new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}`, {
          headers: { Authorization: `Bearer ${visitorTok}` }
        }),
        new URL(`https://queue.maplelounge.app/api/web/rooms/${created.code}`),
        env
      );
      const g2Json = (await get2.json()) as { userId: string };
      expect(g1Json.userId).toMatch(/^p_[0-9a-f]{16}$/);
      expect(g2Json.userId).toBe(g1Json.userId);

      // Visitor now joins directly in DO (simulating Discord "+ Join Queue" click); WS queue entry uses the exact same persisted alias!
      const roomInst = getOrCreateDo(`web:${created.code}`);
      await sendCmd(roomInst, {
        type: "join",
        interactionId: "dc-join-visitor",
        roomId: created.state.roomId,
        actor: { id: "998877665544332211", name: "DcVisitor", ign: "DcVisitor", avatar: null }
      });
      const afterDcJoinWs = (JSON.parse(frames[frames.length - 1]!) as { state: RoomState }).state;
      expect(afterDcJoinWs.queue.some((q) => q.user.id === g1Json.userId)).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
      globalThis.Response = origResponse;
    }
  });
});

describe("MapRoomDO select-menu aliases", () => {
  it("resolves a public alias to the real player before running the command", async () => {
    const preset = resolvePreset("pd3")!;
    let room = createRoom({
      roomId: "r1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 1,
      world: "Windia",
      spots: preset.spots,
      creator: { id: "web_lead", name: "Lead", avatar: null },
      now: Date.now()
    });
    const joined = joinQueue(room, { id: "web_waiting", name: "Waiting", avatar: null }, Date.now());
    if (!joined.ok) throw new Error(joined.error);
    room = joined.state;
    const mock = makeMockDOState({ initialRoomJson: JSON.stringify(room) });
    const inst = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "test-secret" } as Env);
    const read = async () =>
      ((await (await inst.fetch(new Request("https://room.internal/state"))).json()) as { state: RoomState }).state;

    const before = await read();
    const alias = before.publicAliases!["web_waiting"]!;
    const res = await inst.fetch(
      new Request("https://room.internal/command", {
        method: "POST",
        body: JSON.stringify({
          type: "remove",
          interactionId: "i-remove",
          roomId: "r1",
          targetUserId: alias,
          scope: "queue",
          actorId: "web_lead",
          isMod: false
        })
      })
    );
    expect(await res.json()).toMatchObject({ ok: true });
    expect((await read()).queue).toHaveLength(0);
  });
});

describe("MapRoomDO verified IGN co-ownership", () => {
  const env = { DISCORD_BOT_TOKEN: "t" } as never;
  const call = async (roomDo: MapRoomDO, method: string, query = "", body?: unknown) => {
    const res = await roomDo.fetch(
      new Request(`https://room.internal/verified-ign${query}`, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {})
      })
    );
    return (await res.json()) as { record?: { ownerId: string; ownerIds: string[] } | null };
  };
  const alpha = "?ign=alpha&world=Windia";
  const claim = (roomDo: MapRoomDO, ownerId: string, verifiedAt = Date.now(), force = false) =>
    call(roomDo, "PUT", "", { ign: "Alpha", world: "Windia", ownerId, verifiedAt, force });
  const owners = async (roomDo: MapRoomDO) =>
    (await call(roomDo, "GET", alpha)).record?.ownerIds.sort() ?? [];

  it("migrates legacy single-owner rows once, so a released owner stays released", async () => {
    const { state, sql } = createSqliteState();
    sql.exec(
      "CREATE TABLE verified_igns (ign_lower TEXT NOT NULL, world TEXT NOT NULL, ign TEXT NOT NULL, owner_id TEXT NOT NULL, verified_at INTEGER NOT NULL, PRIMARY KEY (ign_lower, world))"
    );
    sql.exec(
      "INSERT INTO verified_igns VALUES (?, ?, ?, ?, ?)",
      "alpha",
      "Windia",
      "Alpha",
      "web:old",
      Date.now()
    );
    const first = new MapRoomDO(state, env);
    expect(await owners(first)).toEqual(["web:old"]);
    expect(sql.exec("SELECT * FROM verified_igns").toArray()).toHaveLength(0);
    await call(first, "DELETE", `${alpha}&ownerId=web:old`);
    expect(await owners(new MapRoomDO(state, env))).toEqual([]);
  });

  it("keeps one Discord owner and at most five web owners", async () => {
    const roomDo = new MapRoomDO(createSqliteState().state, env);
    const base = Date.now() - 1000;
    await claim(roomDo, "discord:1", base);
    for (let i = 1; i <= 6; i++) await claim(roomDo, `web:${i}`, base + i);
    expect(await owners(roomDo)).toEqual(["discord:1", "web:2", "web:3", "web:4", "web:5", "web:6"]);
    const res = await claim(roomDo, "discord:2", base + 10);
    expect(res.record?.ownerId).toBe("discord:2");
    expect(await owners(roomDo)).toEqual(["discord:2", "web:2", "web:3", "web:4", "web:5", "web:6"]);
  });

  it("adds a delegated owner only while the delegating owner still holds the character", async () => {
    const roomDo = new MapRoomDO(createSqliteState().state, env);
    const delegated = (ownerId: string) =>
      roomDo.fetch(
        new Request("https://room.internal/verified-ign", {
          method: "PUT",
          body: JSON.stringify({ ign: "Alpha", world: "Windia", ownerId, requireOwnerId: "discord:1" })
        })
      );
    await claim(roomDo, "discord:1");
    expect((await delegated("web:1")).status).toBe(200);
    expect(await owners(roomDo)).toEqual(["discord:1", "web:1"]);

    // Revocation landing between link creation and redemption
    const [, late] = await Promise.all([claim(roomDo, "discord:2"), delegated("web:2")]);
    expect(late.status).toBe(403);
    expect(await late.json()).toMatchObject({ code: "HANDOFF_REVOKED" });
    expect(await owners(roomDo)).toEqual(["discord:2", "web:1"]);
  });

  it("releases one owner, all of an owner's claims, or the whole character", async () => {
    const roomDo = new MapRoomDO(createSqliteState().state, env);
    await claim(roomDo, "discord:1");
    await claim(roomDo, "web:1");
    await call(roomDo, "DELETE", `${alpha}&ownerId=web:1`);
    expect(await owners(roomDo)).toEqual(["discord:1"]);
    await claim(roomDo, "web:1");
    await call(roomDo, "DELETE", "?ownerId=discord:1&all=1");
    expect(await owners(roomDo)).toEqual(["web:1"]);
    await claim(roomDo, "discord:1");
    await call(roomDo, "DELETE", `${alpha}&force=1`);
    expect(await owners(roomDo)).toEqual([]);
  });

  it("prunes expired owners and replaces everyone on a forced claim", async () => {
    const roomDo = new MapRoomDO(createSqliteState().state, env);
    await claim(roomDo, "web:stale", 1);
    await claim(roomDo, "discord:1");
    expect(await owners(roomDo)).toEqual(["discord:1"]);
    await claim(roomDo, "web:forced", Date.now(), true);
    expect(await owners(roomDo)).toEqual(["web:forced"]);
  });
});

describe("MapRoomDO Leader takeover alarm", () => {
  afterEach(() => vi.useRealTimers());

  it("transfers on the alarm after 60s and schedules it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const { state } = createSqliteState();
    const alarms: number[] = [];
    state.storage.setAlarm = async (t: number | Date) => {
      alarms.push(Number(t));
    };
    const room = new MapRoomDO(state, { DISCORD_BOT_TOKEN: "t" } as unknown as Env);
    const command = async (body: unknown) =>
      (await (await room.fetch(new Request("https://room.internal/command", { method: "POST", body: JSON.stringify(body) }))).json()) as {
        ok: boolean;
        state: RoomState;
      };
    await command({
      type: "open_web", interactionId: "o", roomId: "w_abcd1234", webCode: "abcd1234", mapSlug: "custom",
      mapName: "Map", shortName: "Map", ch: 1, world: "Windia", spots: [{ label: "Top", x: 0.2, y: 0.2 }],
      creator: { id: "web_lead", name: "Lead", ign: "Lead", avatar: null }
    });
    await command({ type: "leave", interactionId: "l", roomId: "w_abcd1234", actorId: "web_lead" });
    await command({ type: "join", interactionId: "j", roomId: "w_abcd1234", actor: { id: "web_two", name: "Two", ign: "Two", avatar: null } });
    const asked = await command({
      type: "claim_leader", interactionId: "c", roomId: "w_abcd1234", isMod: false,
      actor: { id: "web_two", name: "Two", ign: "Two", avatar: null }
    });
    expect(asked.ok).toBe(true);
    expect(alarms.at(-1)).toBe(1_180_000);

    vi.setSystemTime(1_180_000);
    await room.alarm();
    const after = (await (await room.fetch(new Request("https://room.internal/state"))).json()) as { state: RoomState };
    expect(after.state.leaderId).toBe("web_two");
    expect(after.state.pendingLeaderClaim).toBeNull();
  });
});

describe("MapRoomDO sticky check throttle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function setup() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const calls = { gets: 0, posts: 0, patches: 0, notFound: 0, deletes: [] as string[] };
    // A null `latest` stands for a channel read that tells us nothing
    const channel = { latest: "" as string | null, boardDeleted: false };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/messages?limit=1")) {
          calls.gets += 1;
          return Response.json(channel.latest === null ? [] : [{ id: channel.latest }]);
        }
        if (init?.method === "POST" && url.endsWith("/messages")) {
          if (typeof JSON.parse(readRequestBodyText(init.body)).content === "string") {
            channel.latest = "ping";
            return Response.json({ id: "ping" });
          }
          calls.posts += 1;
          channel.latest = `board-${calls.posts}`;
          channel.boardDeleted = false;
          return galleryMessageResponse(channel.latest, `gal-${calls.posts}`, "map-r1.png");
        }
        if (init?.method === "PATCH") {
          if (channel.boardDeleted) {
            calls.notFound += 1;
            return new Response("{}", { status: 404 });
          }
          calls.patches += 1;
          return galleryMessageResponse(url.split("/").pop()!, "gal-p", "map-r2.png");
        }
        if (init?.method === "DELETE") calls.deletes.push(url.split("/").pop()!);
        return new Response(null, { status: 204 });
      })
    );
    const mock = makeMockDOState();
    const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
    const preset = resolvePreset("sleepy3")!;
    const leader = { id: "123456789012345678", name: "BabyMilo", avatar: null };
    await sendCmd(roomDo, {
      type: "open", interactionId: "o", roomId: "r1", guildId: "g1", channelId: "c1",
      mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, ch: 1, world: "Windia",
      spots: preset.spots, creator: leader
    });
    let seq = 0;
    const run = async (cmd: Record<string, unknown>) => {
      expect((await sendCmd(roomDo, { interactionId: `i${++seq}`, roomId: "r1", ...cmd })).ok).toBe(true);
      await mock.flushBackground();
    };
    const join = (id: string) => run({ type: "join", actor: { id, name: id, avatar: null } });
    return { calls, channel, mock, run, join, leader };
  }

  it("flips a closed Discord board back to live buttons and a fresh image on reopen", async () => {
    const { calls, mock, run, leader } = await setup();
    await run({ type: "close", actorId: leader.id, isMod: false });
    const closed = mock.getState()!;
    await run({ type: "reopen", actorId: leader.id, isMod: false, sourceMessageId: "board-1" });
    expect(mock.getState()).toMatchObject({ status: "active", roomId: "r1" });
    expect(mock.getState()!.visualRevision).toBe(closed.visualRevision + 1);
    expect(calls.patches).toBe(2);
    expect(mock.getPending()).toEqual([]);
    expect(mock.getAlarm()).toBeLessThanOrEqual(mock.getState()!.expiresAt);
  });

  it("patches in place without a channel read within 12s, then checks again after idle chat", async () => {
    const { calls, channel, join } = await setup();
    await join("u2");
    await join("u3");
    expect(calls).toMatchObject({ gets: 0, patches: 2, posts: 1 });

    channel.latest = "chatter";
    vi.advanceTimersByTime(13_000);
    await join("u4");
    expect(calls).toMatchObject({ gets: 1, posts: 2, deletes: ["board-1"] });
  });

  it("does not let throttled edits extend the window", async () => {
    const { calls, channel, join } = await setup();
    channel.latest = "chatter";
    vi.advanceTimersByTime(8_000);
    await join("u2");
    expect(calls).toMatchObject({ gets: 0, patches: 1, posts: 1 });
    vi.advanceTimersByTime(8_000);
    await join("u3");
    expect(calls).toMatchObject({ gets: 1, posts: 2 });
  });

  it("closes the room after one retry when a deleted board's channel cannot be read", async () => {
    const { calls, channel, mock, join } = await setup();
    channel.boardDeleted = true;
    channel.latest = null;
    await join("u2");
    expect(calls).toMatchObject({ gets: 1, notFound: 2, posts: 1 });
    expect(mock.getPending()).toHaveLength(0);
    expect(mock.getState()?.status).not.toBe("active");
  });

  it("still reposts at once on bump and on a promotion ping", async () => {
    const { calls, run, join, leader } = await setup();
    await run({ type: "bump", actorId: leader.id, actor: leader, isMod: false });
    expect(calls).toMatchObject({ gets: 0, posts: 2 });
    await join("223456789012345678");
    await run({ type: "fill", spotIndex: 1, targetUserId: "223456789012345678", actor: leader, isMod: false });
    expect(calls).toMatchObject({ gets: 0, posts: 3 });
  });

  it("reposts, not closes, a board deleted inside the throttle window", async () => {
    const { calls, channel, mock, join } = await setup();
    channel.boardDeleted = true;
    channel.latest = "chatter";
    await join("u2");
    expect(calls).toMatchObject({ gets: 1, posts: 2 });
    expect(mock.getState()?.status).toBe("active");
  });
});

describe("MapRoomDO board image resilience", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function setup() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    type Patch = { multipart: boolean; attachments: Array<{ id: string | number; filename?: string }> };
    const patches: Patch[] = [];
    const posts: boolean[] = [];
    // Error statuses for the next PATCHes, in order (0 = succeed)
    const fail = { patch: [] as number[], post: 0 };
    // What Discord reports for a kept attachment: undefined echoes it, null means it was stripped
    const keep: { reply?: string | null } = {};
    let seq = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/messages?limit=1")) return Response.json([{ id: "board-1" }]);
        if (init?.method === "POST") {
          posts.push(init.body instanceof FormData);
          if (fail.post) return new Response("{}", { status: fail.post });
          return galleryMessageResponse("board-1", `gal-${++seq}`, "map-r1.png");
        }
        if (init?.method === "PATCH") {
          const multipart = init.body instanceof FormData;
          const { attachments } = JSON.parse(readRequestBodyText(init.body)) as Pick<Patch, "attachments">;
          patches.push({ multipart, attachments });
          const status = fail.patch.shift();
          if (status) return new Response("{}", { status });
          const sent = attachments[0];
          const id = !sent ? null : multipart ? `gal-${++seq}` : keep.reply === undefined ? String(sent.id) : keep.reply;
          return id
            ? galleryMessageResponse("board-1", id, sent!.filename!)
            : Response.json({ id: "board-1", attachments: [], components: [] });
        }
        return new Response(null, { status: 204 });
      })
    );
    const mock = makeMockDOState();
    const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
    const preset = resolvePreset("sleepy3")!;
    await sendCmd(roomDo, {
      type: "open", interactionId: "o", roomId: "r1", guildId: "g1", channelId: "c1",
      mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, ch: 1, world: "Windia",
      spots: preset.spots, creator: { id: "u1", name: "Lead", avatar: null }
    });
    let n = 0;
    const run = async (cmd: Record<string, unknown>) => {
      patches.length = 0;
      expect((await sendCmd(roomDo, { interactionId: `i${++n}`, roomId: "r1", ...cmd })).ok).toBe(true);
      await mock.flushBackground();
    };
    /** Text-only change: the map card stays the same. */
    const editCh = () => run({ type: "edit_ch", newCh: 2 + (n % 5), actorId: "u1", isMod: false });
    /** Changes the map card. */
    const join = () => run({ type: "join", actor: { id: `v${n}`, name: `P${n}`, avatar: null } });
    const bump = () => run({ type: "bump", actorId: "u1", isMod: false });
    const att = () => mock.getAttachment("board-1")!;
    const render = vi.spyOn(
      roomDo as unknown as { tryRenderBoardImage: (s: RoomState) => Promise<unknown> },
      "tryRenderBoardImage"
    );
    return { patches, posts, fail, keep, mock, editCh, join, bump, att, render, roomDo };
  }

  it("re-arms a start deadline when the alarm runs during an older board PATCH", async () => {
    const { mock, roomDo, editCh } = await setup();
    const state = mock.getState()!;
    const availableAt = Date.now() + 10_000;
    state.queue = [{ user: { id: "later", name: "Later", ign: "Later", avatar: null }, joinedAt: Date.now(), availableAt }];
    mock.setState(state);
    const request = vi.mocked(fetch);
    const respond = request.getMockImplementation()!;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let patchStarted!: () => void;
    const sent = new Promise<void>(resolve => { patchStarted = resolve; });
    request.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH") {
        patchStarted();
        await blocked;
      }
      return respond(url, init);
    });
    const edit = editCh();
    await sent;
    vi.setSystemTime(availableAt);
    const alarm = roomDo.alarm();
    await vi.waitFor(() => expect(mock.getState()?.etaRefresh?.lastAt).toBe(availableAt));
    release();
    await Promise.all([edit, alarm]);
    expect(mock.getAlarm()).toBeLessThanOrEqual(availableAt);
    request.mockClear();
    await roomDo.alarm();
    expect(readRequestBodyText(request.mock.calls[0]![1]?.body)).toContain("Offer to Later");
  });

  it("refreshes the Discord offer at a waiter's start time, even without a leave timer", async () => {
    const { mock, roomDo, editCh } = await setup();
    const state = mock.getState()!;
    const availableAt = Date.now() + 180_000;
    state.queue = [{ user: { id: "later", name: "Later", ign: "Later", avatar: null }, joinedAt: Date.now(), availableAt }];
    mock.setState(state);
    await editCh();
    const calls = vi.mocked(fetch);
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
    calls.mockClear();
    vi.setSystemTime(mock.getAlarm()!);
    await roomDo.alarm();
    expect(readRequestBodyText(calls.mock.calls[0]![1]?.body)).toContain("1m waiting");
    calls.mockClear();
    vi.setSystemTime(availableAt);
    await roomDo.alarm();
    expect(calls).toHaveBeenCalledOnce();
    expect(readRequestBodyText(calls.mock.calls[0]![1]?.body)).toContain("Offer to Later");
    expect(mock.getAlarm()).toBe(availableAt + 60_000);
  });

  it("stops clock edits once the last waiter leaves an empty board", async () => {
    const { mock, roomDo, editCh } = await setup();
    const state = mock.getState()!;
    state.queue = [{ user: { id: "later", name: "Later", avatar: null }, joinedAt: Date.now() }];
    mock.setState(state);
    await editCh();
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
    const res = await sendCmd(roomDo, { type: "leave", roomId: state.roomId, interactionId: "leave-last",
      actorId: "later", scope: "queue" });
    expect(res.ok).toBe(true);
    await mock.flushBackground();
    expect(mock.getState()?.queue).toHaveLength(0);
    expect(mock.getAlarm()).toBeGreaterThan(Date.now() + 60_000);
  });

  it("ticks seated and overdue durations in place without extending the room", async () => {
    const { patches, posts, mock, editCh, render, roomDo } = await setup();
    const state = mock.getState()!;
    state.spots[0]!.occupant = state.leader!;
    state.spots[0]!.seatedAt = Date.now();
    state.spots[0]!.leavingAt = Date.now() + 66 * 60_000;
    mock.setState(state);
    await editCh();
    const start = mock.getState()!;
    const calls = vi.mocked(fetch);
    calls.mockClear();
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
    vi.setSystemTime(mock.getAlarm()!);
    await roomDo.alarm();
    expect(calls).toHaveBeenCalledOnce();
    expect(readRequestBodyText(calls.mock.calls[0]![1]?.body)).toContain("1h 5m left");
    expect(patches.at(-1)).toMatchObject({ multipart: false, attachments: [{ id: "gal-1" }] });
    expect(render).not.toHaveBeenCalled();
    expect(posts).toHaveLength(1);
    expect(mock.getState()).toMatchObject({
      revision: start.revision, updatedAt: start.updatedAt, expiresAt: start.expiresAt
    });
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
    vi.setSystemTime(state.spots[0]!.leavingAt! + 1000);
    await roomDo.alarm();
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
    expect(calls).toHaveBeenCalledTimes(2);
    const body = readRequestBodyText(calls.mock.calls[1]![1]?.body);
    expect(body).toContain("1h 6m seated");
    expect(body).toContain("Over by <1m");
    vi.setSystemTime(mock.getAlarm()!);
    await roomDo.alarm();
    expect(readRequestBodyText(calls.mock.calls[2]![1]?.body)).toContain("Over by 1m");
    expect(mock.getState()!.expiresAt).toBe(start.expiresAt);
    expect(posts).toHaveLength(1);
  });

  it("pauses a missing board's clock without closing the room, and resumes after a room change", async () => {
    const { mock, roomDo, editCh, fail, posts } = await setup();
    const state = mock.getState()!;
    state.spots[0]!.occupant = state.leader!;
    state.spots[0]!.leavingAt = Date.now() + 30 * 60_000;
    mock.setState(state);
    await editCh();
    fail.patch.push(404);
    vi.setSystemTime(mock.getAlarm()!);
    await roomDo.alarm();
    expect(posts).toHaveLength(1);
    expect(mock.getState()?.status).toBe("active");
    expect(mock.getAlarm()).toBeGreaterThan(Date.now() + 60_000);
    await editCh();
    expect(mock.getAlarm()).toBe(Date.now() + 60_000);
  });

  it("uploads a fresh PNG when a kept attachment is rejected, with no cooldown", async () => {
    const { patches, fail, mock, editCh, att } = await setup();
    fail.patch = [400];
    await editCh();
    expect(patches.map((p) => p.multipart)).toEqual([false, true]);
    expect(att()).toMatchObject({ attachment_id: "gal-2", image_retry_after: 0 });
    expect(mock.getState()?.lastAttachmentId).toBe("gal-2");
    expect(att().rendered_visual_revision).toBe(mock.getState()?.visualRevision);
    expect(console.error).toHaveBeenCalledWith(
      "keep-attachment PATCH rejected; retrying with fresh PNG:",
      expect.objectContaining({ status: 400 })
    );
  });

  it("goes text-only when the fresh PNG is rejected too, or cannot be rendered", async () => {
    const rejected = await setup();
    rejected.fail.patch = [400, 413];
    await rejected.editCh();
    expect(rejected.patches.map((p) => p.multipart)).toEqual([false, true, false]);
    expect(rejected.patches[2]?.attachments).toEqual([]);
    expect(rejected.att()).toMatchObject({ attachment_id: null, image_retry_after: Date.now() + 30_000 });

    const unrendered = await setup();
    unrendered.fail.patch = [400];
    unrendered.render.mockResolvedValueOnce(undefined);
    await unrendered.editCh();
    expect(unrendered.patches.map((p) => p.multipart)).toEqual([false, false]);
    expect(unrendered.patches[1]?.attachments).toEqual([]);
  });

  it("keeps the existing image when a render fails during a visual edit", async () => {
    const { patches, mock, join, att, render } = await setup();
    const before = att();
    render.mockResolvedValueOnce(undefined);
    await join();
    expect(mock.getState()!.visualRevision).toBeGreaterThan(before.rendered_visual_revision);
    expect(patches).toEqual([
      { multipart: false, attachments: [{ id: "gal-1", filename: before.attachment_filename }] }
    ]);
    expect(att()).toMatchObject({
      attachment_id: "gal-1",
      rendered_visual_revision: before.rendered_visual_revision
    });
    await join();
    expect(patches[0]?.multipart).toBe(true);
  });

  it("stores a rotated attachment ID, and re-uploads after Discord strips the image", async () => {
    const { patches, keep, mock, editCh, att } = await setup();
    keep.reply = "gal-rotated";
    await editCh();
    expect(att().attachment_id).toBe("gal-rotated");
    expect(mock.getState()?.lastAttachmentId).toBe("gal-rotated");

    keep.reply = null;
    await editCh();
    expect(att()).toMatchObject({ attachment_id: null, attachment_filename: null, image_retry_after: 0 });
    await editCh();
    expect(patches.map((p) => p.multipart)).toEqual([true]);
    expect(att().attachment_id).toBeTruthy();
  });

  it.each([
    { status: 403, cooldown: 10 * 60_000, recovers: false },
    { status: 400, cooldown: 30_000, recovers: true },
    { status: 413, cooldown: 30_000, recovers: true }
  ])("cools down after a $status upload", async ({ status, cooldown, recovers }) => {
    const { patches, fail, join, att } = await setup();
    fail.patch = [status];
    await join();
    expect(att().image_retry_after).toBe(Date.now() + cooldown);
    vi.advanceTimersByTime(31_000);
    await join();
    expect(patches.map((p) => p.multipart)).toEqual([recovers]);
  });

  it("spends a Bump's cooldown bypass once, even when the repost fails", async () => {
    const { patches, posts, fail, join, bump } = await setup();
    fail.patch = [403];
    await join();

    posts.length = 0;
    fail.post = 500;
    fail.patch = [403];
    await bump();
    expect(posts[0]).toBe(true);

    fail.post = 0;
    posts.length = 0;
    await join();
    expect([...posts, ...patches.map((p) => p.multipart)]).not.toContain(true);
  });
});

describe("MapRoomDO self-seating", () => {
  it.each([true, false])("respects the first waiter's readiness (delayed=%s)", async (delayed) => {
    const preset = resolvePreset("pd3")!;
    const now = Date.now();
    const lead = { id: "web_lead", name: "Lead", avatar: null };
    const room = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots,
      creator: lead, now
    });
    room.queue = [{ user: { id: "waiter", name: "Waiter", avatar: null }, joinedAt: now,
      availableAt: delayed ? now + 60_000 : now }];
    const mock = makeMockDOState({ initialRoomJson: JSON.stringify(room) });
    const inst = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "t" } as Env);
    const res = await sendCmd(inst, { type: "seat_self", interactionId: "web:seat", roomId: "r1",
      actor: lead, isMod: false, spotIndex: 0 });
    expect(res.ok).toBe(delayed);
    expect(mock.getState()!.queue).toEqual(room.queue);
    expect(mock.getState()!.spots[0]!.occupant?.id).toBe(delayed ? lead.id : undefined);
  });
});

describe("MapRoomDO scoped leave", () => {
  it("passes the scope through to keep the seat", async () => {
    const preset = resolvePreset("pd3")!;
    const now = Date.now();
    const lead = { id: "web_lead", name: "Lead", avatar: null };
    const base = createRoom({
      roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
      shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots,
      creator: lead, now
    });
    const queued = joinQueue(base, lead, now);
    if (!queued.ok) throw new Error(queued.error);
    const seated = seatOrMoveUser(queued.state, lead.id, 0, lead.id, false, now);
    if (!seated.ok) throw new Error(seated.error);
    const joined = joinQueue(seated.state, lead, now);
    if (!joined.ok) throw new Error(joined.error);
    const mock = makeMockDOState({ initialRoomJson: JSON.stringify(joined.state) });
    const inst = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "t" } as Env);
    const res = await sendCmd(inst, { type: "leave", interactionId: "l", roomId: "r1", actorId: "web_lead", scope: "queue" });
    expect(res.ok).toBe(true);
    const { state } = (await (await inst.fetch(new Request("https://room.internal/state"))).json()) as { state: RoomState };
    expect(state.queue).toHaveLength(0);
    expect(state.spots[0]!.occupant?.id).toBe("web_lead");
  });
});

describe("MapRoomDO sync-loop completion race", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("drains an edit whose recovery alarm completes while runDiscordSyncLoop is resolving", async () => {
    let patches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/messages?limit=1")) return Response.json([{ id: "board-1" }]);
        if (init?.method === "POST") return galleryMessageResponse("board-1", "gal-1", "map-r1.png");
        if (init?.method === "PATCH") {
          patches += 1;
          return galleryMessageResponse("board-1", "gal-1", "map-r1.png");
        }
        return new Response(null, { status: 204 });
      })
    );

    const mock = makeMockDOState();
    const origSetAlarm = mock.ctx.storage.setAlarm.bind(mock.ctx.storage);
    const alarmResolvers: Array<() => void> = [];
    let holdAlarms = false;
    let onNextAlarm: (() => void) | null = null;
    mock.ctx.storage.setAlarm = (async (ts: number) => {
      await origSetAlarm(ts);
      if (holdAlarms) {
        const p = new Promise<void>((resolve) => alarmResolvers.push(resolve));
        const notify = onNextAlarm;
        onNextAlarm = null;
        notify?.();
        await p;
      }
    }) as typeof mock.ctx.storage.setAlarm;

    const roomDo = new MapRoomDO(mock.ctx, { DISCORD_BOT_TOKEN: "tok" } as Env);
    const preset = resolvePreset("sleepy3")!;
    const leader = { id: "123456789012345678", name: "BabyMilo", avatar: null };
    await sendCmd(roomDo, {
      type: "open", interactionId: "o", roomId: "r1", guildId: "g1", channelId: "c1",
      mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, ch: 1, world: "Windia",
      spots: preset.spots, creator: leader
    });
    await mock.flushBackground();
    patches = 0;

    // Start an alarm-triggered sync with no due edits, pausing at its final rescheduleAlarm()
    holdAlarms = true;
    const idleAlarmReached = new Promise<void>((resolve) => {
      onNextAlarm = resolve;
    });
    const idleSync = roomDo.alarm();
    await idleAlarmReached;
    expect(alarmResolvers).toHaveLength(1);

    // Queue a new board edit while the idle sync is awaiting its final setAlarm
    const joinAlarmReached = new Promise<void>((resolve) => {
      onNextAlarm = resolve;
    });
    const joinRes = await sendCmd(roomDo, {
      type: "join", interactionId: "j1", roomId: "r1",
      actor: { id: "u2", name: "Joiner", avatar: null }
    });
    expect(joinRes.ok).toBe(true);
    await joinAlarmReached;
    expect(alarmResolvers).toHaveLength(2);

    // Release both alarms in the same turn so armRecoveryAndSync calls triggerSync()
    // during the microtask between runDiscordSyncLoop resolving and finally clearing syncInFlight
    holdAlarms = false;
    const [resolveIdleAlarm, resolveJoinAlarm] = alarmResolvers;
    resolveIdleAlarm!();
    resolveJoinAlarm!();

    await idleSync;
    await mock.flushBackground();

    expect(patches).toBe(1);
    expect(mock.getPending()).toHaveLength(0);
  });
});

describe("automatic ClassicRank levels", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(ign: string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const preset = resolvePreset("pd3")!;
    const room = createRoom({
      roomId: "room1", guildId: "guild", channelId: "channel", ch: 1,
      mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName,
      world: "Windia", spots: preset.spots, now: Date.now() - 60000,
      creator: { id: "lead", name: "Leader", ign, avatar: null, level: 59, verified: true, verifiedWorld: "Windia" }
    });
    room.status = "active";
    room.messageId = "board";
    const mock = makeMockDOState({ initialRoomJson: JSON.stringify(room) });
    const env = { DISCORD_BOT_TOKEN: "test", CLASSICRANK_API_KEY: "test" } as Env;
    const inst = new MapRoomDO(mock.ctx, env);
    return { room, mock, inst, env };
  }

  it("updates an unseated leader and active players in one batch without granting verification or extending the room", async () => {
    const { room, mock, inst } = setup("LeadOne");
    expect(mock.getAlarm()).toBeLessThanOrEqual(Date.now());
    room.spots[0]!.occupant = { id: "u", name: "User", ign: "Member", avatar: null, level: 50 };
    room.spots[1]!.pendingOffer = { user: { id: "o", name: "Other", ign: "Other", avatar: null, level: 40 },
      offeredAt: Date.now(), expiresAt: Date.now() + 60000 };
    room.queue = [{ user: room.spots[0]!.occupant, joinedAt: Date.now() },
      { user: { id: "q", name: "Queued", ign: "NextGuy", avatar: null, level: 48 }, joinedAt: Date.now() }];
    mock.setState(room);
    mock.setBlockedUntil(Date.now() + 60000);
    const request = vi.fn(async (_url: string) => Response.json({ data: [
      { name: "leadone", level: 63, verified: false }, { name: "Member", level: 51, verified: true },
      { name: "Other", level: 41 }, { name: "NextGuy", level: 301 }
    ] }));
    vi.stubGlobal("fetch", request);
    await inst.alarm();
    const next = mock.getState()!;
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toContain("world=windia&names=LeadOne,Member,Other,NextGuy&");
    expect(next.leader).toEqual({ ...room.leader, level: 63 });
    expect(next.spots[0]!.occupant).toEqual({ ...room.spots[0]!.occupant, level: 51 });
    expect(next.queue.map(entry => entry.user.level)).toEqual([51, 48]);
    expect(next.spots[1]!.pendingOffer!.user.level).toBe(41);
    expect(next).toMatchObject({ updatedAt: room.updatedAt, expiresAt: room.expiresAt,
      revision: room.revision + 1, visualRevision: room.visualRevision, nextLevelRefreshAt: Date.now() + 3600000 });
    expect(JSON.parse(mock.getPending()[0]!.state_json!).leader.level).toBe(63);
    expect(mock.getAlarm()).toBeLessThan(next.nextLevelRefreshAt!);
  });

  it("keeps a refreshed leader's level and portrait when a stale website session rejoins", async () => {
    const { room, mock, env } = setup("MapleLead");
    room.source = "web";
    room.messageId = null;
    room.leader!.maplePhotoUrl = "https://classicrank.com/photos/123.png?v=old";
    const stale = { ...room.leader!, verified: false, verifiedWorld: undefined };
    room.nextLevelRefreshAt = Date.now() + 50 * 60_000; // Pre-upgrade room
    mock.setState(room);
    const restarted = new MapRoomDO(mock.ctx, env);
    expect(mock.getAlarm()).toBeLessThanOrEqual(Date.now());
    const photo = "https://classicrank.com/photos/123.png?v=new";
    const request = vi.fn(async (url: string) => url.includes("/api/avatar/")
      ? new Response(null, { status: 302, headers: { Location: photo } })
      : Response.json({ data: [{ name: "maplelead", level: 64, photo: "https://classicrank.com/api/avatar/windia/MapleLead?v=new" }] }));
    vi.stubGlobal("fetch", request);
    await restarted.alarm();
    const fresh = mock.getState()!;
    expect(fresh.leader).toMatchObject({ level: 64, maplePhotoUrl: photo });
    expect(fresh.visualRevision).toBe(room.visualRevision + 1);
    expect(fresh.expiresAt).toBe(room.expiresAt);
    const again = new MapRoomDO(mock.ctx, env);
    const response = await sendCmd(again, { type: "seat_self", roomId: room.roomId, interactionId: "web:rejoin",
      actor: stale, spotIndex: 0, isMod: false });
    expect(response.ok).toBe(true);
    for (const user of [mock.getState()!.spots[0]!.occupant, mock.getState()!.leader]) {
      expect(user).toMatchObject({ level: 64, maplePhotoUrl: photo });
      expect(user?.verified).not.toBe(true);
    }
    expect(request).toHaveBeenCalledTimes(2);
    expect(mock.getAlarm()).toBe(fresh.nextLevelRefreshAt);
  });

  it("checks newcomers promptly without resetting the hourly schedule or retrying missing IGNs in a loop", async () => {
    const { room, mock, inst } = setup("RoomLead");
    room.source = "web";
    room.messageId = null;
    mock.setState(room);
    const request = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ name: "RoomLead", level: 64 }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ name: "Newcomer", level: 52 }] }));
    vi.stubGlobal("fetch", request);
    await inst.alarm();
    const hourly = mock.getState()!.nextLevelRefreshAt;
    vi.advanceTimersByTime(60_000);
    for (const ign of ["Newcomer", "Absent"]) {
      const actor = { id: "web_" + ign, name: ign, ign, avatar: null, level: 45 };
      expect((await sendCmd(inst, { type: "join", actor, roomId: room.roomId, interactionId: "web:" + ign })).ok).toBe(true);
    }
    expect(mock.getAlarm()).toBe(Date.now() + 3000);
    vi.advanceTimersByTime(3000);
    await inst.alarm();
    expect(request.mock.calls[1]![0]).toContain("names=Newcomer,Absent&");
    expect(mock.getState()!.queue.map(q => q.user.level)).toEqual([52, 45]);
    expect(mock.getState()!.nextLevelRefreshAt).toBe(hourly);
    expect(mock.getAlarm()).toBe(hourly);
  });

  it("persists hourly checks across restarts and skips unchanged edits and failed lookups", async () => {
    const { room, mock, inst, env } = setup("NoChange");
    const request = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ name: "NoChange", level: 59 }] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", request);
    await inst.alarm();
    const restart = new MapRoomDO(mock.ctx, env);
    expect(mock.getAlarm()).toBe(Date.now() + 3600000);
    vi.advanceTimersByTime(3599999);
    await restart.alarm();
    expect(request).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await restart.alarm();
    expect(request).toHaveBeenCalledTimes(2);
    expect(mock.getState()).toMatchObject({ leader: room.leader, revision: room.revision, nextLevelRefreshAt: Date.now() + 3600000 });
    expect(mock.getPending()).toHaveLength(0);
  });

  it("never applies an in-flight lookup to a replacement room", async () => {
    const { room, mock, inst } = setup("Replaced");
    vi.stubGlobal("fetch", async () => {
      mock.setState({ ...room, roomId: "room2" });
      return Response.json({ data: [{ name: "Replaced", level: 88 }] });
    });
    await inst.alarm();
    expect(mock.getState()).toMatchObject({ roomId: "room2", leader: room.leader });
    expect(mock.getPending()).toHaveLength(0);
  });
});
