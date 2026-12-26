import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MapRoomDO } from "../src/room-do.ts";
import { OFFER_TTL_MS, PING_TTL_MS, type Env, type RoomState } from "../src/types.ts";
import { createSqliteState } from "./shims/sqlite-state.ts";

const T0 = 1_000_000;
const LEADER = "123456789012345678";
const OFFERED = "223456789012345678";
const EXPIRY = T0 + OFFER_TTL_MS;

interface Notice {
  content: string;
  allowed_mentions: { parse: string[]; users?: string[] };
  nonce: string;
}

describe("MapRoomDO spot offer expiry", () => {
  let notices: Notice[];
  let deletes: string[];
  let noticeStatus: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    notices = [];
    deletes = [];
    noticeStatus = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "DELETE") {
          deletes.push(url.split("/").pop()!);
          return new Response(null, { status: 204 });
        }
        if (typeof init?.body === "string") {
          const body = JSON.parse(init.body);
          if (typeof body.content === "string" && body.content.startsWith("⏰")) {
            if (noticeStatus !== 200) return new Response("{}", { status: noticeStatus });
            notices.push(body);
            return Response.json({ id: `notice-${notices.length}` });
          }
        }
        return Response.json(url.includes("?limit=1") ? [] : { id: "msg" });
      })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function setup(opts: { leaderId?: string; web?: boolean; db?: ReturnType<typeof createSqliteState> } = {}) {
    const db = opts.db ?? createSqliteState();
    const alarms: number[] = [];
    const background: Promise<unknown>[] = [];
    db.state.storage.setAlarm = async (t: number | Date) => {
      alarms.push(Number(t));
    };
    db.state.waitUntil = (p: Promise<unknown>) => {
      background.push(p);
    };
    const room = new MapRoomDO(db.state, { DISCORD_BOT_TOKEN: "t" } as unknown as Env);
    const flush = async () => {
      while (background.length) await Promise.all(background.splice(0));
    };
    let seq = 0;
    const command = async (cmd: Record<string, unknown>) => {
      const res = await room.fetch(
        new Request("https://room.internal/command", {
          method: "POST",
          body: JSON.stringify({ interactionId: `i${++seq}`, roomId: "r1", ...cmd })
        })
      );
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      await flush();
    };
    const state = async () => {
      const res = await room.fetch(new Request("https://room.internal/state"));
      const body = (await res.json()) as { state: RoomState };
      await flush();
      return body.state;
    };

    const leader = { id: opts.leaderId ?? LEADER, name: "Lead", ign: "Lead", avatar: null };
    const map = {
      mapSlug: "custom", mapName: "Map", shortName: "Map", ch: 1, world: "Windia",
      spots: [{ label: "Top", x: 0.2, y: 0.2 }, { label: "Bot", x: 0.5, y: 0.5 }]
    };
    await command(
      opts.web
        ? { type: "open_web", webCode: "abcd1234", creator: leader, ...map }
        : { type: "open", guildId: "g1", channelId: "c1", creator: leader, ...map }
    );
    await command({ type: "join", actor: { id: OFFERED, name: "Aimie", avatar: null } });
    await command({ type: "fill", spotIndex: 1, targetUserId: OFFERED, actor: leader, isMod: false });

    const rows = (table: string) => db.sql.exec(`SELECT * FROM ${table}`).toArray();
    return { db, room, alarms, flush, command, state, rows, leader };
  }

  it("keeps the spot open, pings a Discord Leader once on alarm, and deletes the ping later", async () => {
    const { room, alarms, flush, state, rows } = await setup();
    expect(alarms.at(-1)).toBeLessThanOrEqual(EXPIRY);

    vi.setSystemTime(EXPIRY);
    await room.alarm();
    await flush();

    const after = await state();
    expect(after.spots[1]!.occupant).toBeNull();
    expect(after.spots[1]!.pendingOffer).toBeNull();
    expect(notices).toEqual([
      expect.objectContaining({
        content: `⏰ <@${LEADER}> — **Aimie** didn't claim **2 · Bot** in time. The spot is open again.`,
        allowed_mentions: { parse: [], users: [LEADER] }
      })
    ]);
    expect(notices[0]!.nonce.length).toBeLessThanOrEqual(25);
    expect(alarms.at(-1)).toBe(EXPIRY + PING_TTL_MS);

    await room.alarm();
    await flush();
    expect(notices).toHaveLength(1);
    expect(deletes).not.toContain("notice-1");

    vi.setSystemTime(EXPIRY + PING_TTL_MS);
    await room.alarm();
    await flush();
    expect(deletes).toContain("notice-1");
    expect(rows("pending_deletes")).toEqual([]);
  });

  it("sends the ping when a read finds the expired offer before the alarm does", async () => {
    const { state, rows } = await setup();
    vi.setSystemTime(EXPIRY);
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    await state();
    expect(notices).toHaveLength(1);
    expect(rows("pending_expiry_pings")).toEqual([]);
  });

  it.each(["web_lead", "guest_lead"])("names a %s Leader without any mention", async (leaderId) => {
    const { state } = await setup({ leaderId });
    vi.setSystemTime(EXPIRY);
    await state();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toBe(
      "⏰ **Lead** — **Aimie** didn't claim **2 · Bot** in time. The spot is open again."
    );
    expect(notices[0]!.allowed_mentions).toEqual({ parse: [] });
  });

  it("queues nothing for a Web room without a Discord channel", async () => {
    const { state, rows } = await setup({ web: true, leaderId: "web_lead" });
    vi.setSystemTime(EXPIRY);
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    expect(rows("pending_expiry_pings")).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("retries after a 5xx and drops the ping on a 4xx", async () => {
    const { room, alarms, flush, state, rows } = await setup();
    noticeStatus = 500;
    vi.setSystemTime(EXPIRY);
    await state();
    expect(rows("pending_expiry_pings")).toHaveLength(1);

    noticeStatus = 403;
    vi.setSystemTime(alarms.at(-1)!);
    await room.alarm();
    await flush();
    expect(rows("pending_expiry_pings")).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("drops an unsent ping once the spot is offered again or the room closes", async () => {
    for (const close of [false, true]) {
      vi.setSystemTime(T0);
      const { room, flush, command, state, rows, leader } = await setup();
      noticeStatus = 500;
      vi.setSystemTime(EXPIRY);
      await state();
      await command(
        close
          ? { type: "close", actor: leader, isMod: false }
          : { type: "join", actor: { id: OFFERED, name: "Aimie", avatar: null } }
      );
      if (!close) await command({ type: "fill", spotIndex: 1, targetUserId: OFFERED, actor: leader, isMod: false });
      noticeStatus = 200;
      vi.setSystemTime(EXPIRY + 60_000);
      await room.alarm();
      await flush();
      expect(rows("pending_expiry_pings")).toEqual([]);
      expect(notices).toEqual([]);
    }
  });

  it("boots a deployed database that has neither new table", async () => {
    const db = createSqliteState();
    const first = await setup({ db });
    db.sql.exec("DROP TABLE pending_expiry_pings");
    db.sql.exec("DROP TABLE pending_deletes");

    const room = new MapRoomDO(db.state, { DISCORD_BOT_TOKEN: "t" } as unknown as Env);
    vi.setSystemTime(EXPIRY);
    await room.alarm();
    await first.flush();
    expect(notices).toHaveLength(1);
  });
});
