import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MapRoomDO } from "../src/room-do.ts";
import {
  EXPIRY_PING_MAX_AGE_MS,
  OFFER_TTL_MS,
  PING_TTL_MS,
  type Env,
  type RoomState
} from "../src/types.ts";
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
  let promotions: Notice[];
  let deletes: string[];
  let noticeStatus: number;
  let noticeAttempts: number;
  let deleteStatus: number;
  let unarchives: number;
  let archived: boolean;
  let duringUnarchive: () => unknown;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    notices = [];
    promotions = [];
    deletes = [];
    noticeStatus = 200;
    noticeAttempts = 0;
    deleteStatus = 204;
    unarchives = 0;
    archived = false;
    duringUnarchive = () => {};
    const archivedError = () => Response.json({ code: 50083 }, { status: 400 });
    const failure = (status: number) => Response.json({ retry_after: 30 }, { status });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "DELETE") {
          if (archived) return archivedError();
          deletes.push(url.split("/").pop()!);
          return deleteStatus === 204 ? new Response(null, { status: 204 }) : failure(deleteStatus);
        }
        if (typeof init?.body === "string") {
          const body = JSON.parse(init.body);
          if (body.archived === false) {
            unarchives += 1;
            archived = false;
            await duringUnarchive();
            return Response.json({});
          }
          if (typeof body.content === "string" && (body.content.startsWith("⏰") || body.content.startsWith("@here "))) {
            noticeAttempts += 1;
            if (archived) return archivedError();
            if (noticeStatus !== 200) return failure(noticeStatus);
            notices.push(body);
            return Response.json({ id: `notice-${notices.length}` });
          }
          if (typeof body.content === "string") promotions.push(body);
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
    const env = { DISCORD_BOT_TOKEN: "t" } as unknown as Env;
    const room = new MapRoomDO(db.state, env);
    const flush = async () => {
      while (background.length) await Promise.all(background.splice(0));
    };
    let seq = 0;
    // Does not flush, so it can run while a sync is in flight
    const post = async (cmd: Record<string, unknown>) => {
      const res = await room.fetch(
        new Request("https://room.internal/command", {
          method: "POST",
          body: JSON.stringify({ interactionId: `i${++seq}`, roomId: "r1", ...cmd })
        })
      );
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    };
    const command = async (cmd: Record<string, unknown>) => {
      await post(cmd);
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
    return { db, room, alarms, flush, post, command, state, rows, leader, env };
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
        content: `⏰ <@${LEADER}> — **Aimie** didn't claim **2 · Bot** in time. The spot is open again. <@${OFFERED}> Offer expired · use **+ Join Queue** to rejoin at the back.`,
        allowed_mentions: { parse: [], users: [LEADER, OFFERED] }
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

  it("keeps a guest reservation through alarms and lets the leader claim it later", async () => {
    const { room, command, state, rows, flush, leader } = await setup();
    await command({ type: "claim", spotIndex: 1, actor: leader, isMod: false });
    const guest = { id: "guest_oak", ign: "Oak", name: "Oak", avatar: null };
    await command({ type: "add_guest", actorId: leader.id, isMod: false, guest, spotIndex: null, trainMinutes: 90 });
    await command({ type: "fill", actor: leader, isMod: false, spotIndex: 1, allowOccupied: true });
    const ping = promotions.find(body => body.content.includes("No expiry"));
    expect(ping?.content).toContain("Oak");
    expect(ping?.content).not.toContain("You're on");
    vi.setSystemTime(EXPIRY + 600_000);
    await room.alarm();
    await flush();
    const spot = (await state()).spots[1]!;
    expect(spot.occupant?.id).toBe(OFFERED);
    expect(spot.pendingOffer?.expiresAt).toBeNull();
    expect(notices).toEqual([]);
    expect(rows("pending_expiry_pings")).toEqual([]);
    await command({ type: "claim", actor: leader, isMod: false, spotIndex: 1 });
    const seated = (await state()).spots[1]!;
    expect(seated.occupant?.id).toBe(guest.id);
    expect(seated.leavingAt).toBe(Date.now() + 90 * 60_000);
  });

  it.each([OFFERED, null])("keeps web self-signups timed and tags only a matching server profile (%s)", async userId => {
    const { command, state, leader, env } = await setup();
    const lookup = vi.fn(async () => Response.json({ userId }));
    env.MAP_ROOMS = {
      idFromName: (name: string) => name,
      get: (name: string) => name === "g1:profiles" ? { fetch: lookup } : { fetch: async () => Response.json({ claimed: true }) }
    } as unknown as Env["MAP_ROOMS"];
    promotions = [];
    const actor = { id: "web_oak", ign: "Oak", name: "Oak", avatar: null };
    await command({ type: "join", actor });
    expect(promotions).toEqual([]);
    await command({ type: "fill", actor: leader, isMod: false, spotIndex: 0, targetUserId: actor.id });
    expect((await state()).spots[0]!.pendingOffer?.expiresAt).toBe(EXPIRY);
    expect(lookup).toHaveBeenCalledWith("https://room.internal/profile-by-ign?ign=Oak&world=Windia");
    expect(promotions).toHaveLength(1);
    expect(promotions[0]!.content).toContain(userId ? `<@${userId}>` : "**Oak**");
    expect(promotions[0]!.allowed_mentions.users ?? []).toEqual(userId ? [userId] : []);
  });

  it("sends the ping when a read finds the expired offer before the alarm does", async () => {
    const { state, rows } = await setup();
    vi.setSystemTime(EXPIRY);
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    await state();
    expect(notices).toHaveLength(1);
    expect(rows("pending_expiry_pings")).toEqual([]);
  });

  it.each(["web_lead", "guest_lead"])("names a %s Leader and only mentions the player", async (leaderId) => {
    const { state } = await setup({ leaderId });
    vi.setSystemTime(EXPIRY);
    await state();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toBe(
      `⏰ **Lead** — **Aimie** didn't claim **2 · Bot** in time. The spot is open again. <@${OFFERED}> Offer expired · use **+ Join Queue** to rejoin at the back.`
    );
    expect(notices[0]!.allowed_mentions).toEqual({ parse: [], users: [OFFERED] });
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

  async function expire() {
    const room = await setup();
    vi.setSystemTime(EXPIRY);
    await room.state();
    return room;
  }

  async function wake(room: Awaited<ReturnType<typeof setup>>, at: number) {
    vi.setSystemTime(at);
    await room.room.alarm();
    await room.flush();
  }

  it("waits out a 429 on the ping and then sends it once", async () => {
    noticeStatus = 429;
    const room = await expire();
    expect(room.alarms.at(-1)).toBe(EXPIRY + 30_000);

    noticeStatus = 200;
    await wake(room, EXPIRY + 29_000);
    expect(noticeAttempts).toBe(1);
    await wake(room, EXPIRY + 30_000);
    await wake(room, EXPIRY + 31_000);
    expect(notices).toHaveLength(1);
  });

  it("unarchives the thread to send the ping and to delete it", async () => {
    const room = await setup();
    archived = true;
    vi.setSystemTime(EXPIRY);
    await room.state();
    expect(notices).toHaveLength(1);
    expect(unarchives).toBe(1);

    archived = true;
    await wake(room, EXPIRY + PING_TTL_MS);
    expect(unarchives).toBe(2);
    expect(deletes).toContain("notice-1");
    expect(room.rows("pending_deletes")).toEqual([]);
  });

  it.each([429, 500])("keeps the delete queued through a %i and retries it", async (status) => {
    const room = await expire();
    deleteStatus = status;
    await wake(room, EXPIRY + PING_TTL_MS);
    expect(room.rows("pending_deletes")).toHaveLength(1);
    const retryAt = room.alarms.at(-1)!;
    expect(retryAt).toBeGreaterThan(EXPIRY + PING_TTL_MS);

    deleteStatus = 204;
    await wake(room, retryAt);
    expect(deletes.filter((id) => id === "notice-1")).toHaveLength(2);
    expect(room.rows("pending_deletes")).toEqual([]);
  });

  it("drops the delete when the notice is already gone", async () => {
    const room = await expire();
    deleteStatus = 404;
    await wake(room, EXPIRY + PING_TTL_MS);
    expect(room.rows("pending_deletes")).toEqual([]);
  });

  it("pings whoever leads at send time, and nobody once the Leader steps down", async () => {
    const next = "323456789012345678";
    for (const stepDown of [false, true]) {
      vi.setSystemTime(T0);
      notices = [];
      noticeStatus = 500;
      const room = await expire();
      await room.command({ type: "join", actor: { id: next, name: "Next", avatar: null } });
      await room.command(
        stepDown
          ? { type: "step_down_leader", actor: room.leader, isMod: false }
          : { type: "pass_leader", targetUserId: next, actor: room.leader, isMod: false }
      );
      noticeStatus = 200;
      await wake(room, EXPIRY + 60_000);
      expect(notices.map((n) => n.allowed_mentions.users)).toEqual(stepDown ? [] : [[next, OFFERED]]);
      expect(room.rows("pending_expiry_pings")).toEqual([]);
    }
  });

  it("does not send late once Discord may have forgotten the nonce", async () => {
    noticeStatus = 500;
    const room = await expire();
    noticeStatus = 200;
    await wake(room, EXPIRY + EXPIRY_PING_MAX_AGE_MS);
    expect(noticeAttempts).toBe(1);
    expect(room.rows("pending_expiry_pings")).toEqual([]);
  });

  it.each(["pass_leader", "step_down_leader"])(
    "rechecks the Leader after unarchiving when %s lands meanwhile",
    async (type) => {
      const next = "323456789012345678";
      const room = await setup();
      await room.command({ type: "join", actor: { id: next, name: "Next", avatar: null } });
      archived = true;
      duringUnarchive = () => room.post({ type, targetUserId: next, actor: room.leader, isMod: false });
      vi.setSystemTime(EXPIRY);
      await room.state();
      expect(notices.map((n) => n.allowed_mentions.users)).toEqual(type === "pass_leader" ? [[next, OFFERED]] : []);
      expect(room.rows("pending_expiry_pings")).toEqual([]);
    }
  );

  it("does not retry after an unarchive that outlasts the deadline", async () => {
    const room = await setup();
    archived = true;
    duringUnarchive = () => vi.setSystemTime(EXPIRY + EXPIRY_PING_MAX_AGE_MS);
    vi.setSystemTime(EXPIRY);
    await room.state();
    expect(unarchives).toBe(1);
    expect(noticeAttempts).toBe(1);
    expect(room.rows("pending_expiry_pings")).toEqual([]);
    expect(room.rows("pending_deletes")).toEqual([]);
  });

  it("pings for a lapsed pre-offer while the occupant stays seated", async () => {
    const { room, flush, command, state, leader } = await setup();
    // Seat a player on Spot 1, then offer that occupied spot to another waiter
    const seated = "323456789012345678";
    await command({ type: "join", actor: { id: seated, name: "Seated", avatar: null } });
    await command({ type: "seat_move", spotIndex: 0, targetUserId: seated, actor: leader, isMod: false });
    const next = "423456789012345678";
    await command({ type: "join", actor: { id: next, name: "Next", avatar: null } });
    await command({ type: "fill", spotIndex: 0, targetUserId: next, actor: leader, isMod: false });
    vi.setSystemTime(EXPIRY);
    await room.alarm();
    await flush();

    expect((await state()).spots[0]!.occupant?.id).toBe(seated);
    expect(notices.map((n) => n.content)).toContain(
      `⏰ <@${LEADER}> — **Next** didn't claim **1 · Top** in time. <@${next}> Offer expired · use **+ Join Queue** to rejoin at the back.`
    );
  });

  it("drops the ping once the offered player holds the spot anyway", async () => {
    const { room, flush, command, state, rows, leader } = await setup();
    noticeStatus = 500;
    vi.setSystemTime(EXPIRY);
    await state();
    await command({ type: "join", actor: { id: OFFERED, name: "Aimie", avatar: null } });
    await command({ type: "seat_move", spotIndex: 1, targetUserId: OFFERED, actor: leader, isMod: false });
    noticeStatus = 200;
    vi.setSystemTime(EXPIRY + 60_000);
    await room.alarm();
    await flush();
    expect(rows("pending_expiry_pings")).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("drops a late ping once another player has been seated on the spot", async () => {
    const { room, flush, command, state, rows, leader } = await setup();
    noticeStatus = 500;
    vi.setSystemTime(EXPIRY);
    await state();
    const other = "323456789012345678";
    vi.setSystemTime(EXPIRY + 1000);
    await command({ type: "join", actor: { id: other, name: "Other", avatar: null } });
    await command({ type: "seat_move", spotIndex: 1, targetUserId: other, actor: leader, isMod: false });
    noticeStatus = 200;
    vi.setSystemTime(EXPIRY + 60_000);
    await room.alarm();
    await flush();
    expect(rows("pending_expiry_pings")).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("adds the offered player column to a deployed ping table", async () => {
    const db = createSqliteState();
    const first = await setup({ db });
    db.sql.exec("ALTER TABLE pending_expiry_pings DROP COLUMN offered_user_id");

    const room = new MapRoomDO(db.state, { DISCORD_BOT_TOKEN: "t" } as unknown as Env);
    vi.setSystemTime(EXPIRY);
    await room.alarm();
    await first.flush();
    expect(notices).toHaveLength(1);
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

  it("sends a @here cover ping in the thread, strips @everyone, and enforces the 5-minute cooldown", async () => {
    const { room, flush, command, rows } = await setup();
    notices.length = 0;
    await command({
      type: "request_cover",
      spotIndex: 0,
      actor: { id: "999999999999999999", name: "Bob", ign: "Shyboii", avatar: null }
    });
    expect(rows("pending_cover_pings")).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toBe(
      "@here Need someone to cover **1 · Top** (open now) at **Map (Ch. 1)** (requested by Shyboii)."
    );
    expect(notices[0]!.allowed_mentions).toEqual({ parse: ["everyone"] });

    // Cooldown rejects an immediate duplicate
    const againRes = await room.fetch(
      new Request("https://room.internal/command", {
        method: "POST",
        body: JSON.stringify({
          interactionId: "cover-dup",
          roomId: "r1",
          type: "request_cover",
          spotIndex: 0,
          actor: { id: "999999999999999999", name: "Bob", ign: "Shyboii", avatar: null }
        })
      })
    );
    const again = (await againRes.json()) as { ok: boolean; reply: string };
    await flush();
    expect(again.ok).toBe(false);
    expect(again.reply).toContain("Cover was already requested");
  });
});
