import { afterEach, describe, expect, it, vi } from "vitest";
import { clearClassicRankCache } from "../src/classicrank.ts";
import worker from "../src/index.ts";
import { createRoom, editSpots, passLeader } from "../src/state.ts";
import { resolvePreset } from "../src/presets.ts";
import {
  buildDiscordWebRoomCode,
  clearPartnerRateLimits,
  extractWebRoomCode,
  signVerifyCheckToken,
  sanitizeWebReply,
  signWebToken,
  verifyWebToken,
  buildWebRoomUrl,
  buildSignedWebRoomUrl,
  claimVerifiedIgn,
  lookupVerifiedIgn,
  lookupDirectoryEntry,
  releaseAllVerifiedIgnsForOwner,
  releaseVerifiedIgn,
  resolveLeaderTarget,
  upsertDirectoryEntry,
  WEB_TOKEN_TTL_MS
} from "../src/web-api.ts";
import { signVerifiedIgnToken, signVerifyHandoffToken, verifyVerifiedIgnToken, VERIFIED_PASS_TTL_MS } from "../src/verify.ts";
import { parseCustomId } from "../src/discord-security.ts";
import type { Env, PresetSpot, RoomState, UserRef } from "../src/types.ts";

import { createRoomNamespace, createSqliteState } from "./shims/sqlite-state.ts";
import { MapRoomDO } from "../src/room-do.ts";

describe("MapleLounge Web Queue API", () => {
  it("handles presets, CORS, standalone web room lifecycle, per-spot queueing, and Discord-synced token auth", async () => {
    const rooms = new Map<string, RoomState>();
    const directory = new Map<string, Record<string, unknown>>();

    const makeStub = (doName: string) => ({
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/directory") {
          if (init?.method === "PUT") {
            const b = JSON.parse(String(init.body)) as { code: string };
            directory.set(b.code, b);
            return Response.json({ ok: true });
          }
          const code = parsed.searchParams.get("code");
          if (code) return Response.json({ entry: directory.get(code) ?? null });
          return Response.json({
            rooms: Array.from(directory.values()).filter((r) => r.isPublic && r.status === "active")
          });
        }
        if (parsed.pathname === "/verified-ign") {
          return Response.json({ record: null });
        }
        if (parsed.pathname === "/state") {
          return Response.json({ state: rooms.get(doName) ?? null });
        }
        if (parsed.pathname === "/command") {
          const cmd = JSON.parse(String(init?.body)) as { type: string; [k: string]: unknown };
          if (cmd.type === "open_web") {
            const created = createRoom({
              roomId: String(cmd.roomId),
              guildId: "web",
              channelId: String(cmd.webCode),
              mapSlug: String(cmd.mapSlug),
              mapName: String(cmd.mapName),
              shortName: String(cmd.shortName),
              ch: Number(cmd.ch),
              world: cmd.world === "Zenith" ? "Zenith" : "Windia",
              spots: cmd.spots as Array<{ label: string; x: number; y: number }>,
              creator: cmd.creator as RoomState["spots"][0]["occupant"] & object,
              now: Date.now()
            });
            created.source = "web";
            created.webCode = String(cmd.webCode);
            rooms.set(doName, created);
            return Response.json({ ok: true, reply: "Opened!", state: created });
          }
          const current = rooms.get(doName);
          if (!current) return Response.json({ ok: false, reply: "Not found" });
          if (cmd.type === "join") {
            const actor = cmd.actor as { id: string; name: string; ign?: string };
            const prefs = cmd.preferredSpots as number[] | undefined;
            current.queue.push({
              user: { id: actor.id, name: actor.name, avatar: null, ign: actor.ign },
              joinedAt: Date.now(),
              ...(prefs && prefs.length > 0 ? { preferredSpots: prefs } : {})
            });
            current.revision += 1;
            return Response.json({ ok: true, reply: "Joined!", state: current });
          }
          if (cmd.type === "edit_ch") {
            if (!cmd.isMod && current.leaderId !== cmd.actorId) {
              return Response.json({ ok: false, reply: "Leader only" });
            }
            current.ch = Number(cmd.newCh);
            current.revision += 1;
            return Response.json({ ok: true, reply: `Ch ${current.ch}`, state: current });
          }
          if (cmd.type === "edit_spots") {
            const out = editSpots(current, cmd.spots as PresetSpot[], String(cmd.actorId), Boolean(cmd.isMod), Date.now());
            if (!out.ok) return Response.json({ ok: false, reply: out.error });
            rooms.set(doName, out.state);
            return Response.json({ ok: true, reply: out.reply, state: out.state });
          }
          return Response.json({ ok: true, reply: `ok:${cmd.type}`, state: current });
        }
        return new Response("Not Found", { status: 404 });
      })
    });

    const stubs = new Map<string, ReturnType<typeof makeStub>>();
    const env = {
      DISCORD_PUBLIC_KEY: "00".repeat(32),
      DISCORD_BOT_TOKEN: "web-test-secret",
      DISCORD_APPLICATION_ID: "app1",
      MAP_ROOMS: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((name: string) => {
          let s = stubs.get(name);
          if (!s) {
            s = makeStub(name);
            stubs.set(name, s);
          }
          return s;
        })
      }
    } as unknown as Env;

    // 1. Preflight + Presets with MapleLounge CORS
    const preflight = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/presets", {
        method: "OPTIONS",
        headers: { Origin: "https://maplelounge.app" }
      }),
      env
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://maplelounge.app");

    const presetsRes = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/presets", {
        headers: { Origin: "https://maplelounge.app" }
      }),
      env
    );
    expect(presetsRes.status).toBe(200);
    const presetsJson = (await presetsRes.json()) as { presets: Array<{ slug: string }> };
    expect(presetsJson.presets.map((p) => p.slug)).toContain("rotting2");

    // 2. Create standalone web room
    const createRes = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/rooms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://maplelounge.app"
        },
        body: JSON.stringify({
          mapSlug: "rotting2",
          ch: 15,
          world: "Windia",
          creator: { id: "web_lead1", ign: "RaskinRobbi" }
        })
      }),
      env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      code: string;
      leaderToken: string;
      state: RoomState;
    };
    expect(created.ok).toBe(true);
    expect(created.state.source).toBe("web");

    // Public listing is disabled (private link-only queues); caller can refresh only known codes
    const listRes = await worker.fetch(new Request("https://queue.maplelounge.app/api/web/rooms"), env);
    const listJson = (await listRes.json()) as { rooms: Array<{ code: string }> };
    expect(listJson.rooms).toHaveLength(0);

    const knownRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms?codes=${created.code}`),
      env
    );
    const knownJson = (await knownRes.json()) as { rooms: Array<{ code: string }> };
    expect(knownJson.rooms.some((r) => r.code === created.code)).toBe(true);

    // 3. Another web player joins with specific preferred spots [1, 2] and receives a signed sessionToken
    const joinRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "join",
          actor: { id: "web_p2", ign: "Asianeu" },
          preferredSpots: [1, 2]
        })
      }),
      env
    );
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as {
      ok: boolean;
      state: RoomState;
      sessionToken?: string;
      userId?: string;
    };
    expect(joined.state.queue[0]?.preferredSpots).toEqual([1, 2]);
    expect(joined.sessionToken).toBeTruthy();
    // Serialized room hides internal IDs & raw user IDs behind per-room pseudonyms
    expect(joined.state.guildId).toBe("");
    expect(joined.state.channelId).toBe("");
    expect(joined.state.leaderId).toMatch(/^p_[0-9a-f]{16}$/);
    expect(joined.userId).toMatch(/^p_[0-9a-f]{16}$/);

    // 3b. Unauthenticated attacker copying leaderId CANNOT take over or mutate the room!
    const takeoverRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "edit_ch",
          newCh: 12,
          actor: { id: "web_p1", ign: "RaskinRobbi" }
        })
      }),
      env
    );
    expect(takeoverRes.status).toBe(401);

    // 3c. Channel > 40 is rejected cleanly
    const badChRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${created.leaderToken}`
        },
        body: JSON.stringify({ action: "edit_ch", newCh: 45 })
      }),
      env
    );
    expect(badChRes.status).toBe(400);

    // 3d. Rejoining with an existing web_ token & a new IGN updates the actor and reissues the token (M1)
    const rejoinRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${joined.sessionToken}`
        },
        body: JSON.stringify({
          action: "join",
          preferredSpots: [0],
          actor: { id: "web_p2", ign: "NewCharX" }
        })
      }),
      env
    );
    expect(rejoinRes.status).toBe(200);
    const rejoined = (await rejoinRes.json()) as {
      ok: boolean;
      state: RoomState;
      sessionToken?: string;
    };
    expect(rejoined.sessionToken).toBeTruthy();
    expect(rejoined.state.queue.some((q) => q.user.ign === "NewCharX")).toBe(true);

    // 3e. GET /api/web/rooms?codes= strips doName and roomId (M2)
    const codesRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms?codes=${created.code}`),
      env
    );
    expect(codesRes.status).toBe(200);
    const codesJson = (await codesRes.json()) as { rooms: Array<Record<string, unknown>> };
    expect(codesJson.rooms.length).toBe(1);
    expect(codesJson.rooms[0]?.doName).toBeUndefined();
    expect(codesJson.rooms[0]?.roomId).toBeUndefined();

    // 3f. POST /api/web/verify/start fails fast with 503 VERIFY_UNAVAILABLE when CLASSICRANK_API_KEY is unset (M6)
    const verifyStartRes = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/verify/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerId: "web:abc123", ign: "RaskinRobbi", world: "Windia" })
      }),
      env
    );
    expect(verifyStartRes.status).toBe(503);
    expect(((await verifyStartRes.json()) as { code?: string }).code).toBe("VERIFY_UNAVAILABLE");

    // 3g. sanitizeWebReply replaces <@rawId> mentions with player IGNs (M2)
    const rawRoom = rooms.get(`web:${created.code}`)!;
    const cleanedReply = sanitizeWebReply("Offer belongs to <@web_lead1> and <@999999999>.", rawRoom);
    expect(cleanedReply).toContain("**RaskinRobbi**");
    expect(cleanedReply).not.toContain("web_lead1");
    expect(cleanedReply).not.toContain("999999999");

    // 4. Leader edits channel using signed leaderToken
    const editRes = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${created.leaderToken}`
        },
        body: JSON.stringify({ action: "edit_ch", newCh: 9 })
      }),
      env
    );
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as { state: RoomState }).state.ch).toBe(9);

    // 4b. edit_spots forwards a sanitized note; omitting it keeps the note, null clears it
    const saveSpots = async (note?: unknown) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms/${created.code}/action`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${created.leaderToken}`
          },
          body: JSON.stringify({
            action: "edit_spots",
            spots: created.state.spots.map((sp, i) => ({
              label: sp.label,
              x: sp.x,
              y: sp.y,
              ...(i === 0 && note !== undefined ? { note } : {})
            }))
          })
        }),
        env
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { state: RoomState }).state.spots[0]?.note;
    };
    expect(await saveSpots(`Rec.\nLv 55+ ${"x".repeat(80)}`)).toBe(`Rec. Lv 55+ ${"x".repeat(48)}`);
    expect(await saveSpots()).toBe(`Rec. Lv 55+ ${"x".repeat(48)}`);
    expect(await saveSpots(42)).toBe(`Rec. Lv 55+ ${"x".repeat(48)}`);
    expect(await saveSpots(null)).toBeNull();

    // 5. Discord-synced room blocks unauthenticated actions, allows valid HMAC Discord token
    const rs2 = resolvePreset("rotting2")!;
    const dcRoom = createRoom({
      roomId: "dc-room-1",
      guildId: "g1",
      channelId: "ch1",
      mapSlug: rs2.slug,
      mapName: rs2.name,
      shortName: rs2.shortName,
      ch: 7,
      world: "Windia",
      spots: rs2.spots,
      creator: { id: "u-discord-1", name: "Jin", ign: "RaskinRobbi", avatar: null },
      now: Date.now()
    });
    const dcCode = buildDiscordWebRoomCode("g1", "ch1");
    rooms.set("g1:ch1", dcRoom);
    directory.set(dcCode, { code: dcCode, doName: "g1:ch1", isPublic: false, status: "active" });

    const unauthDc = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${dcCode}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "edit_ch", newCh: 11 })
      }),
      env
    );
    expect(unauthDc.status).toBe(401);

    const dcToken = await signWebToken(
      {
        code: dcCode,
        doName: "g1:ch1",
        r: "dc-room-1",
        u: "u-discord-1",
        name: "RaskinRobbi",
        ign: "RaskinRobbi",
        m: 0,
        exp: Date.now() + WEB_TOKEN_TTL_MS
      },
      env.DISCORD_BOT_TOKEN
    );
    const authDc = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${dcCode}/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${dcToken}`
        },
        body: JSON.stringify({ action: "edit_ch", newCh: 11 })
      }),
      env
    );
    expect(authDc.status).toBe(200);
    expect(((await authDc.json()) as { state: RoomState }).state.ch).toBe(11);
  });

  it("extracts web room codes from bare codes and MapleLounge URLs and accepts attach custom_ids", () => {
    expect(extractWebRoomCode("ab12cd34")).toBe("ab12cd34");
    expect(extractWebRoomCode("  https://maplelounge.app/queue/AB12cd34?t=xyz  ")).toBe("ab12cd34");
    expect(extractWebRoomCode("https://maplelounge.app/#queue/zy98xw76")).toBe("zy98xw76");
    expect(extractWebRoomCode("not a valid code!")).toBeNull();
    expect(parseCustomId("mq:launcher:attach")).toEqual({ roomId: "launcher", action: "attach" });
    expect(parseCustomId("mq:launcher:attach_modal")).toEqual({ roomId: "launcher", action: "attach_modal" });
    expect(parseCustomId("mq:w_ab12cd34:join")).toEqual({ roomId: "w_ab12cd34", action: "join" });
  });
});

describe("MapleLounge Discord bot invite", () => {
  const invite = (env: Partial<Env>) =>
    worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/discord-invite"),
      { MAP_ROOMS: { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({}) }) }, ...env } as unknown as Env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );

  it("redirects to the bot OAuth2 invite with least-privilege permissions", async () => {
    const res = await invite({ DISCORD_APPLICATION_ID: "123456789012345678" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      "https://discord.com/oauth2/authorize?client_id=123456789012345678&scope=bot+applications.commands&permissions=309237746688"
    );
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 503 when the application ID is missing or not a snowflake", async () => {
    for (const DISCORD_APPLICATION_ID of ["", "   ", "not-a-snowflake", "1234567890123456"]) {
      const res = await invite({ DISCORD_APPLICATION_ID });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: "Discord bot invite is not configured." });
    }
    expect((await invite({})).status).toBe(503);
  });
});

describe("MapleLounge ClassicRank endpoints", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearClassicRankCache();
    clearPartnerRateLimits();
  });

  const get = (path: string, env: Partial<Env>, ip = "192.0.2.1") =>
    worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/classicrank${path}`, {
        headers: { "CF-Connecting-IP": ip }
      }),
      {
        MAP_ROOMS: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: async () => Response.json({}) })
        },
        ...env
      } as unknown as Env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );

  it("serves guild on single lookup, batch and roster with cache headers", async () => {
    const keys: (string | null)[] = [];
    const guild = { name: "Delulu", id: 7, emblem: null };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get("Authorization"));
      const url = new URL(String(input));
      if (url.pathname.includes("/guilds/")) {
        if (url.pathname.endsWith("/Missing")) return new Response("no", { status: 404 });
        if (url.pathname.endsWith("/Busy")) return new Response("no", { status: 429 });
        return Response.json({ data: { id: 7, name: "Delulu", roster: [] } });
      }
      const character = { name: "Alpha", photo: "https://classicrank.com/photos/1.png", guild };
      return Response.json({ data: url.searchParams.has("names") ? [character] : character });
    });
    const env = { CLASSICRANK_API_KEY: "secret" };

    const single = await get("?ign=Alpha&world=Windia", env);
    expect(await single.json()).toMatchObject({ ok: true, guild, character: { ign: "Alpha" } });

    const batch = await get("/batch?world=Windia&names=Alpha,alpha", env);
    expect(batch.headers.get("Cache-Control")).toBe("public, max-age=1800");
    expect(await batch.json()).toMatchObject({ ok: true, world: "Windia", characters: [{ ign: "Alpha", guild }] });

    const roster = await get("/guild?world=Windia&name=Delulu", env);
    expect(roster.headers.get("Cache-Control")).toBe("public, max-age=900");
    expect(await roster.json()).toMatchObject({ ok: true, guild: { name: "Delulu", roster: [] } });
    expect(keys).toEqual(["Bearer secret", "Bearer secret", "Bearer secret"]);

    const partial = await get("/batch?world=Windia&names=Alpha,Ghost", env);
    expect(partial.headers.get("Cache-Control")).toBe("no-store");

    expect((await get("/guild?world=Windia&name=Missing", env)).status).toBe(404);
    expect((await get("/guild?world=Windia&name=Delulu", {})).status).toBe(503);
    expect((await get("/guild?world=Windia&name=Busy", env)).status).toBe(429);
    expect((await get("/guild?world=Nope&name=Delulu", env)).status).toBe(400);
    expect((await get("/batch?world=Windia&names=!!", env)).status).toBe(400);
    const tooMany = Array.from({ length: 41 }, (_, i) => `Name${i}`).join(",");
    expect((await get(`/batch?world=Windia&names=${tooMany}`, env)).status).toBe(400);
  });

  it("limits each IP to 20 partner lookups a minute", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ data: { name: "Delulu" } }));
    const env = { CLASSICRANK_API_KEY: "secret" };
    const path = "/guild?world=Windia&name=Delulu";
    for (let i = 0; i < 20; i++) expect((await get(path, env)).status).toBe(200);

    const limited = await get("/batch?world=Windia&names=Alpha", env);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await get(path, env, "192.0.2.2")).status).toBe(200);
  });

  it("returns 503 on upstream 5xx or timeout with a key set", async () => {
    const env = { CLASSICRANK_API_KEY: "secret" };
    for (const upstream of [
      async () => new Response("boom", { status: 502 }),
      async () => {
        throw new DOMException("timed out", "TimeoutError");
      }
    ]) {
      vi.stubGlobal("fetch", upstream);
      for (const path of ["/batch?world=Windia&names=Alpha", "/guild?world=Windia&name=Delulu"]) {
        const res = await get(path, env);
        expect(res.status).toBe(503);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
    }
  });

  it("degrades gracefully for batch without an API key", async () => {
    vi.stubGlobal("fetch", async () => new Response("unauthorized", { status: 401 }));
    const res = await get("/batch?world=Zenith&names=Alpha", {});
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, world: "Zenith", characters: [] });
  });
});

describe("MapleLounge ClassicRank whisper verification API", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearClassicRankCache();
    clearPartnerRateLimits();
  });

  const who = { ownerId: "web:owner1", ign: "alpha", world: "Windia" };
  const code = "LOUNGE-ABC123";
  let sentRef = "";
  const record = (over: Record<string, unknown> = {}) => ({
    status: "pending",
    code,
    name: "Alpha",
    world: "windia",
    ref: sentRef,
    scanner: "Scanner",
    steps: ["/w Scanner", code],
    expires_in: 600,
    ...over
  });

  function setup() {
    const claims = new Map<string, { ownerId: string }>();
    const calls: string[] = [];
    const upstream = {
      start: () => Response.json({ data: record() }, { status: 201 }),
      poll: () => Response.json({ data: record() }),
      swap: () => Response.json({ data: record({ scanner: "Other" }) })
    };
    const stub = {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        if (init?.method === "PUT") {
          const b = JSON.parse(String(init.body)) as { ign: string; ownerId: string };
          const cur = claims.get(b.ign.toLowerCase());
          if (cur && cur.ownerId !== b.ownerId) {
            return Response.json({ ok: false, error: "IGN is already verified by another player." }, { status: 409 });
          }
          claims.set(b.ign.toLowerCase(), b);
          return Response.json({ ok: true, record: b });
        }
        return Response.json({ record: claims.get((parsed.searchParams.get("ign") ?? "").toLowerCase()) ?? null });
      })
    };
    const env = {
      DISCORD_BOT_TOKEN: "secret",
      CLASSICRANK_API_KEY: "cr-key",
      MAP_ROOMS: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => stub) }
    } as unknown as Env;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/v1/characters/")) {
        return Response.json({ data: { world: "windia", name: "Alpha", photo: "https://classicrank.com/photos/1.png" } });
      }
      calls.push(`${init?.method} ${url.split("/api/v1")[1]}`);
      if (url.endsWith("/swap")) return upstream.swap();
      if (url.endsWith("/verify")) {
        sentRef = (JSON.parse(String(init?.body)) as { ref: string }).ref;
        return upstream.start();
      }
      return upstream.poll();
    }) as unknown as typeof fetch;
    const post = async (path: string, body: unknown, ip = "1.1.1.1") => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/verify/${path}`, {
          method: "POST",
          headers: { "CF-Connecting-IP": ip },
          body: JSON.stringify(body)
        }),
        env
      );
      return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
    };
    /** Start a check and return the body a client would poll and swap with. */
    const begin = async () => {
      const started = await post("start", who);
      return { ...who, code, checkToken: String(started.body.checkToken) };
    };
    return { claims, calls, upstream, post, begin, env };
  }

  it("starts a check with the canonical IGN, or issues a token when ClassicRank already verified it", async () => {
    const { upstream, post, claims } = setup();
    expect(await post("start", who)).toMatchObject({
      status: 200,
      body: { status: "pending", ign: "Alpha", world: "Windia", code, scanner: "Scanner", expiresIn: 600 }
    });
    expect(claims.size).toBe(0);

    upstream.start = () => Response.json({ data: { status: "verified", via: "classicrank", name: "Alpha" } });
    const instant = await post("start", who);
    expect(instant.body).toMatchObject({ status: "verified", via: "classicrank", ign: "Alpha" });
    expect(instant.body.verifiedToken).toBeTruthy();

    // An IGN verified elsewhere can still be proven by whisper
    upstream.start = () => Response.json({ data: record() }, { status: 201 });
    expect(await post("start", { ...who, ownerId: "web:someoneelse" })).toMatchObject({
      status: 200,
      body: { status: "pending", code }
    });
  });

  it("refuses an instant pass without a whisper for an IGN someone else owns", async () => {
    const { upstream, post, env } = setup();
    env.MAP_ROOMS = createRoomNamespace(env);
    const directory = env.MAP_ROOMS.get("global:web_directory" as never);
    await directory.fetch("https://room.internal/verified-ign", {
      method: "PUT",
      body: JSON.stringify({ ign: "Alpha", world: "Windia", ownerId: "discord:1" })
    });
    upstream.start = () => Response.json({ data: { status: "verified", name: "Alpha" } });
    const res = await post("start", who);
    expect(res.status).toBe(409);
    expect(res.body.verifiedToken).toBeUndefined();
    const stored = await directory.fetch("https://room.internal/verified-ign?ign=alpha&world=Windia");
    expect(await stored.json()).toMatchObject({ record: { ownerIds: ["discord:1"] } });
  });

  it("rejects web callers posing as a Discord owner and reports a missing Scanner", async () => {
    const { upstream, post, calls } = setup();
    for (const path of ["start", "poll", "swap"]) {
      expect((await post(path, { ...who, code, ownerId: "discord:123456" })).status).toBe(400);
      expect((await post(path, { ...who, code, ownerId: "zzz:1" })).status).toBe(400);
    }
    expect((await post("poll", { ...who, code: "nope" })).status).toBe(400);
    expect(calls).toHaveLength(0);

    upstream.start = () => Response.json({ code: "no_scanner" }, { status: 503 });
    expect(await post("start", who)).toMatchObject({ status: 503, body: { code: "NO_SCANNER" } });
  });

  it("polls pending, expired and verified checks, and enforces the 1-to-1 lock", async () => {
    const { upstream, post, claims, begin } = setup();
    const check = await begin();
    upstream.poll = () =>
      Response.json({ data: record({ heard: { message: "Wrong character" }, note: "waiting" }) });
    expect((await post("poll", check)).body).toMatchObject({
      status: "pending",
      heard: { message: "Wrong character" },
      note: "waiting"
    });

    upstream.poll = () => Response.json({ data: record({ status: "expired" }) });
    expect((await post("poll", check)).body).toMatchObject({ ok: true, status: "expired" });

    upstream.poll = () => Response.json({ data: record({ status: "verified" }) });
    const done = await post("poll", check);
    expect(done.body).toMatchObject({ status: "verified", ign: "Alpha", via: "whisper" });
    expect(done.body.verifiedToken).toBeTruthy();

    claims.set("alpha", { ownerId: "web:faster" });
    expect((await post("poll", check)).status).toBe(409);
  });

  it("sends ClassicRank a random ref and requires the signed checkToken", async () => {
    const { upstream, post, claims, calls, begin } = setup();
    const first = await begin();
    const ref = sentRef;
    expect(ref).toMatch(/^mlchk_[0-9a-f]{16}$/);
    await begin();
    expect(sentRef).not.toBe(ref);

    const check = await begin();
    upstream.poll = () => Response.json({ data: record({ status: "verified" }) });
    calls.length = 0;
    const forged = await signVerifyCheckToken(
      { ref: sentRef, ownerId: who.ownerId, ign: "Alpha", world: "Windia", exp: Date.now() + 60_000 },
      "not-the-secret"
    );
    const expired = await signVerifyCheckToken(
      { ref: sentRef, ownerId: who.ownerId, ign: "Alpha", world: "Windia", exp: Date.now() - 1 },
      "secret"
    );
    const [payload, sig] = check.checkToken.split(".") as [string, string];
    for (const bad of [
      { checkToken: undefined },
      { checkToken: `${payload}x.${sig}` },
      { checkToken: forged },
      { checkToken: expired },
      { ownerId: "web:thief" },
      { ign: "Bravo" },
      { world: "Zenith" }
    ]) {
      expect((await post("poll", { ...check, ...bad })).status).toBe(403);
      expect((await post("swap", { ...check, ...bad })).status).toBe(403);
    }
    expect(calls).toHaveLength(0);
    // A token from an earlier check does not open a later one
    expect((await post("poll", first)).status).toBe(403);
    expect(claims.size).toBe(0);
    expect((await post("poll", check)).body.status).toBe("verified");
  });

  it("refuses codes belonging to another ref, character or world, before any claim or swap", async () => {
    const { upstream, post, claims, calls, begin } = setup();
    const check = await begin();
    for (const over of [{ ref: "mlchk_other" }, { name: "Bravo" }, { world: "zenith" }, { ref: null }]) {
      upstream.poll = () => Response.json({ data: record({ status: "verified", ...over }) });
      expect((await post("poll", check)).status).toBe(403);
      expect((await post("swap", check)).status).toBe(403);
    }
    expect(claims.size).toBe(0);
    expect(calls.some((c) => c.endsWith("/swap"))).toBe(false);
  });

  it("normalizes expiry to epoch milliseconds", async () => {
    const { upstream, post } = setup();
    const startWith = async (over: Record<string, unknown>) => {
      upstream.start = () =>
        Response.json({ data: record({ expires_in: undefined, ...over }) }, { status: 201 });
      return (await post("start", who)).body as { expiresAt: number; expiresIn: number };
    };
    const iso = "2030-12-21T18:19:11Z";
    expect((await startWith({ expires_at: iso })).expiresAt).toBe(Date.parse(iso));
    expect((await startWith({ expires_at: 1924107551 })).expiresAt).toBe(1924107551000);
    expect((await startWith({ expires_at: 1924107551000 })).expiresAt).toBe(1924107551000);
    for (const [over, seconds] of [[{ expires_in: 300 }, 300], [{}, 900]] as const) {
      const before = Date.now();
      const body = await startWith(over);
      expect(body.expiresAt).toBeGreaterThanOrEqual(before + seconds * 1000);
      expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + seconds * 1000);
      expect(body.expiresIn).toBe(seconds);
    }
  });

  it("returns a finished or expired check from swap", async () => {
    const { upstream, post, claims, begin } = setup();
    const check = await begin();
    upstream.swap = () => Response.json({ data: { status: "expired", code } });
    expect((await post("swap", check)).body).toMatchObject({ ok: true, status: "expired" });
    expect(claims.size).toBe(0);

    upstream.swap = () => Response.json({ data: { status: "pending", code: "LOUNGE-NEW999", scanner: "Other" } });
    expect((await post("swap", check)).body).toMatchObject({ code: "LOUNGE-NEW999", scanner: "Other" });
    upstream.swap = () => Response.json({ data: { status: "pending", scanner: "Other" } });
    expect((await post("swap", check)).body.code).toBe(code);

    upstream.swap = () => Response.json({ data: { status: "verified", code } });
    const done = await post("swap", check);
    expect(done.body).toMatchObject({ status: "verified", ign: "Alpha" });
    expect(done.body.verifiedToken).toBeTruthy();
    expect(claims.get("alpha")?.ownerId).toBe("web:owner1");
  });

  it("limits each IP to 60 verify requests a minute and passes through upstream 429", async () => {
    const { upstream, post, begin } = setup();
    const check = await begin();
    for (let i = 0; i < 59; i++) expect((await post("poll", check)).status).toBe(200);
    const limited = await post("poll", check);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await post("start", who)).status).toBe(429);
    expect((await post("poll", check, "2.2.2.2")).status).toBe(200);

    upstream.poll = () => new Response("slow down", { status: 429, headers: { "Retry-After": "7" } });
    const upstreamLimited = await post("poll", check, "3.3.3.3");
    expect(upstreamLimited.status).toBe(429);
    expect(upstreamLimited.headers.get("Retry-After")).toBe("7");
  });

  it("swaps the Scanner only for a waiting check it owns", async () => {
    const { upstream, post, calls, begin } = setup();
    const check = await begin();
    calls.length = 0;
    expect((await post("swap", check)).body).toMatchObject({ status: "pending", code, scanner: "Other" });
    expect(calls).toEqual([`GET /verify/${code}`, `POST /verify/${code}/swap`]);

    upstream.swap = () => Response.json({ code: "no_scanner" }, { status: 503 });
    expect(await post("swap", check)).toMatchObject({ status: 503, body: { code: "NO_SCANNER" } });

    upstream.poll = () => Response.json({ data: record({ status: "expired" }) });
    calls.length = 0;
    expect((await post("swap", check)).body).toMatchObject({ status: "expired" });
    expect(calls).toEqual([`GET /verify/${code}`]);
  });
});

describe("Discord to web verified IGN handoff", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearClassicRankCache();
    clearPartnerRateLimits();
  });

  async function setup() {
    const env = { DISCORD_BOT_TOKEN: "secret", CLASSICRANK_API_KEY: "cr-key" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    const upstream = {
      character: () =>
        Response.json({
          data: { world: "windia", name: "Alpha", level: 94, job: "Hunter", photo: "https://classicrank.com/photos/1.png" }
        })
    };
    globalThis.fetch = vi.fn(async () => upstream.character()) as unknown as typeof fetch;
    await claimVerifiedIgn(env, "Alpha", "Windia", "discord:1");
    const token = (over: Partial<{ d: string; exp: number }> = {}) =>
      signVerifyHandoffToken({ d: "1", ign: "Alpha", w: "Windia", exp: Date.now() + 60_000, ...over }, "secret");
    const redeem = async (body: unknown) => {
      const res = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/verify/handoff", {
          method: "POST",
          headers: { Origin: "https://maplelounge.app", "CF-Connecting-IP": "9.9.9.9" },
          body: JSON.stringify(body)
        }),
        env
      );
      return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
    };
    const owners = async () => (await lookupVerifiedIgn(env, "Alpha", "Windia"))?.ownerIds.sort() ?? [];
    return { env, upstream, token, redeem, owners };
  }

  it("adds the browser as a co-owner and returns a pass with character metadata", async () => {
    const { token, redeem, owners } = await setup();
    const res = await redeem({ token: await token(), ownerId: "web:abcd1" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://maplelounge.app");
    expect(res.body).toMatchObject({
      ok: true,
      ign: "Alpha",
      world: "Windia",
      photoUrl: "https://classicrank.com/photos/1.png",
      level: 94,
      job: "Hunter",
      guild: null
    });
    const pass = await verifyVerifiedIgnToken(String(res.body.verifiedToken), "secret");
    expect(pass).toMatchObject({ ownerId: "web:abcd1", ign: "Alpha", world: "Windia", verifiedAt: res.body.verifiedAt });
    expect(pass!.exp).toBe(pass!.verifiedAt + VERIFIED_PASS_TTL_MS);
    expect(await owners()).toEqual(["discord:1", "web:abcd1"]);
  });

  it("still redeems when ClassicRank fails", async () => {
    const { upstream, token, redeem } = await setup();
    upstream.character = () => new Response("down", { status: 500 });
    const res = await redeem({ token: await token(), ownerId: "web:abcd1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ photoUrl: null, level: null, job: null, guild: null });
  });

  it("rejects expired, tampered and missing tokens and bad owner IDs", async () => {
    const { token, redeem, owners } = await setup();
    for (const bad of [await token({ exp: Date.now() - 1 }), `${await token()}x`]) {
      const res = await redeem({ token: bad, ownerId: "web:abcd1" });
      expect(res).toMatchObject({ status: 401, body: { ok: false, code: "HANDOFF_EXPIRED" } });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect((await redeem({ ownerId: "web:abcd1" })).status).toBe(400);
    for (const ownerId of ["WEB:abcd1", "discord:123", "zzz:1234"]) {
      expect((await redeem({ token: await token(), ownerId })).status).toBe(400);
    }
    expect(await owners()).toEqual(["discord:1"]);
  });

  it("refuses a link whose Discord account was released or replaced", async () => {
    const { env, token, redeem, owners } = await setup();
    const link = await token();
    await releaseAllVerifiedIgnsForOwner(env, "discord:1");
    const released = await redeem({ token: link, ownerId: "web:abcd1" });
    expect(released).toMatchObject({ status: 403, body: { code: "HANDOFF_REVOKED" } });
    expect(await owners()).toEqual([]);

    await claimVerifiedIgn(env, "Alpha", "Windia", "discord:2");
    expect((await redeem({ token: link, ownerId: "web:abcd1" })).status).toBe(403);
    expect(await owners()).toEqual(["discord:2"]);
  });

  it("reports a directory outage as 503, not as revocation", async () => {
    const { env, token, redeem } = await setup();
    const link = await token();
    for (const fetch of [
      async () => new Response("boom", { status: 500 }),
      async () => {
        throw new Error("unreachable");
      }
    ]) {
      env.MAP_ROOMS = { idFromName: (n: string) => n, get: () => ({ fetch }) } as unknown as DurableObjectNamespace;
      const res = await redeem({ token: link, ownerId: "web:abcd1" });
      expect(res).toMatchObject({ status: 503, body: { code: "VERIFY_UNAVAILABLE" } });
    }
  });

  it("does not add the browser when revocation lands just before the claim", async () => {
    const { env, token, redeem, owners } = await setup();
    const rooms = env.MAP_ROOMS;
    env.MAP_ROOMS = {
      idFromName: (n: string) => n,
      get: (n: string) => ({
        fetch: async (url: string, init?: RequestInit) => {
          const room = rooms.get(n as never);
          if (init?.method === "PUT" && String(init.body).includes("requireOwnerId")) {
            await room.fetch(`https://room.internal/verified-ign?ownerId=discord:1&all=1`, { method: "DELETE" });
          }
          return room.fetch(url, init);
        }
      })
    } as unknown as DurableObjectNamespace;
    expect((await redeem({ token: await token(), ownerId: "web:abcd1" })).status).toBe(403);
    expect(await owners()).toEqual([]);
  });

  it("keeps every signed room link within Discord's limit at maximum input sizes", async () => {
    const id = "1234567890123456789";
    const pass = await signVerifyHandoffToken(
      { d: id, ign: "Abcdefghijklm", w: "Windia", exp: Date.now() + 60_000 },
      "secret"
    );
    for (const version of ["2026-12-21%2015%3A38%3A52", "f".repeat(64), "f".repeat(300)]) {
      const claims = {
        code: "dcabcdefghij",
        doName: `${id}:${id}`,
        r: id,
        u: id,
        name: "Abcdefghijklm",
        ign: "Abcdefghijklm",
        photo: `https://classicrank.com/photos/1017171.png?v=${version}`,
        v: 1 as const,
        m: 1 as const,
        exp: Date.now() + WEB_TOKEN_TTL_MS
      };
      for (const vp of [pass, undefined]) {
        const url = new URL(await buildSignedWebRoomUrl(claims, "secret", vp));
        expect(url.href.length).toBeLessThanOrEqual(512);
        const params = new URLSearchParams(url.hash.split("?")[1]);
        expect(params.get("vp")).toBe(vp ?? null);
        expect(await verifyWebToken(params.get("t"), "secret")).toMatchObject({ u: id, ign: "Abcdefghijklm" });
      }
    }
  });

  it("shares the per-IP verify rate limit", async () => {
    const { redeem } = await setup();
    for (let i = 0; i < 60; i++) expect((await redeem({ ownerId: "web:abcd1" })).status).toBe(400);
    const limited = await redeem({ ownerId: "web:abcd1" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("fits a room token and handoff pass into a Discord link button with real-sized IDs", async () => {
    const id = "1234567890123456789";
    const claims = {
      code: "dcabcdefghij",
      doName: `${id}:${id}`,
      r: id,
      u: id,
      name: "Abcdefghijklm",
      ign: "Abcdefghijklm",
      photo: "https://classicrank.com/photos/1017171.png?v=1798264000",
      v: 1 as const,
      m: 1 as const,
      exp: Date.now() + WEB_TOKEN_TTL_MS
    };
    const room = await signWebToken(claims, "secret", true);
    const pass = await signVerifyHandoffToken({ d: id, ign: claims.ign, w: "Windia", exp: claims.exp }, "secret");
    const url = buildWebRoomUrl(claims.code, room, pass);
    expect(url).toContain(`&vp=${pass}`);
    expect(url.length).toBeLessThanOrEqual(512);
    expect(await verifyWebToken(room, "secret")).toEqual(claims);
    expect(buildWebRoomUrl(claims.code, "x".repeat(400), pass)).not.toContain("&vp=");
  });
});

describe("web Leader claims and verification", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    const pass = (ign: string, ownerId: string) =>
      signVerifiedIgnToken(
        { ign, world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
        "secret"
      );
    const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const open = async (verifiedToken?: string) => {
      const res = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha", verifiedToken } });
      const code = res.body.code as string;
      const session = { Authorization: `Bearer ${res.body.sessionToken}` };
      const act = (body: unknown, headers: Record<string, string> = session) => api(`/${code}/action`, body, headers);
      return { code, session, act };
    };
    return { env, pass, api, open };
  }

  it("lets a queued participant claim a vacated Leader role, but not a proof-only caller", async () => {
    const { env, pass, open } = await setup();
    const room = await open();
    const joined = await room.act({ action: "join", actor: { id: "web_bravo", ign: "Bravo" } }, {});
    await room.act({ action: "step_down_leader" });
    await claimVerifiedIgn(env, "Other", "Windia", "web:other");
    const proofOnly = await room.act({ action: "claim_leader" }, { "X-Verified-Token": await pass("Other", "web:other") });
    expect(proofOnly.status).toBe(403);
    const claimed = await room.act(
      { action: "claim_leader" },
      { Authorization: `Bearer ${joined.body.sessionToken}` }
    );
    expect(claimed.body).toMatchObject({ ok: true, canManage: true });
    expect(claimed.body.state.leader.ign).toBe("Bravo");

    // A non-queued web visitor with an IGN can also establish a session and claim vacant leadership directly
    await room.act({ action: "step_down_leader" }, { Authorization: `Bearer ${joined.body.sessionToken}` });
    const directClaim = await room.act(
      { action: "claim_leader", actor: { id: "web_charlie", ign: "Charlie" } },
      {}
    );
    expect(directClaim.status).toBe(200);
    expect(directClaim.body).toMatchObject({ ok: true, canManage: true });
    expect(directClaim.body.sessionToken).toBeTruthy();
    expect(directClaim.body.state.leader.ign).toBe("Charlie");
  });

  it("keeps the offered player seated and Leader when their claim carries another character's proof", async () => {
    const { env, pass, open } = await setup();
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:alpha");
    await claimVerifiedIgn(env, "Other", "Windia", "web:other");
    const room = await open(await pass("Alpha", "web:alpha"));
    await room.act({ action: "leave" });
    await room.act({ action: "join", actor: { ign: "Alpha", verifiedToken: await pass("Alpha", "web:alpha") } });
    expect((await room.act({ action: "fill", spotIndex: 0 })).body.ok).toBe(true);
    const claimed = await room.act(
      { action: "claim", spotIndex: 0 },
      { ...room.session, "X-Verified-Token": await pass("Other", "web:other") }
    );
    expect(claimed.body.ok).toBe(true);
    expect(claimed.body.state.spots[0].occupant.ign).toBe("Alpha");
    expect(claimed.body.state.leader.ign).toBe("Alpha");
  });

  it("recognises a second device once the Leader verifies after creating the room", async () => {
    const { env, pass, api, open } = await setup();
    const room = await open();
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:one");
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:two");
    const second = { "X-Verified-Token": await pass("Alpha", "web:two") };
    expect((await api(`/${room.code}`, undefined, second)).body.canManage).toBe(false);
    await room.act({ action: "edit_ch", newCh: 2 }, { ...room.session, "X-Verified-Token": await pass("Alpha", "web:one") });
    expect((await api(`/${room.code}`, undefined, second)).body.canManage).toBe(true);
  });
});

describe("late Leader verification on GET", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("activates a second device on GET without clearing the Leader's avatar or portrait", async () => {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    const avatar = "0123456789abcdef0123456789abcdef";
    const photo = "https://classicrank.com/photos/1.png";
    const room = () => env.MAP_ROOMS.get("web:abcd1234" as never);
    const creator = { id: "42", name: "DiscordName", ign: "Alpha", avatar, maplePhotoUrl: photo };
    await room().fetch("https://room.internal/command", {
      method: "POST",
      body: JSON.stringify({
        type: "open_web", interactionId: "o", roomId: "w_abcd1234", webCode: "abcd1234", mapSlug: "custom",
        mapName: "Map", shortName: "Map", ch: 1, world: "Windia", spots: [{ label: "Top", x: 0.2, y: 0.2 }],
        creator
      })
    });
    await room().fetch("https://room.internal/command", {
      method: "POST",
      body: JSON.stringify({ type: "join", interactionId: "j0", roomId: "w_abcd1234", actor: creator })
    });
    await room().fetch("https://room.internal/command", {
      method: "POST",
      body: JSON.stringify({ type: "seat_move", interactionId: "s0", roomId: "w_abcd1234", targetUserId: "42", spotIndex: 0, actorId: "42", isMod: false })
    });
    const session = await signWebToken(
      {
        code: "abcd1234", doName: "web:abcd1234", r: "w_abcd1234", u: "42", name: "Alpha", ign: "Alpha",
        photo: "https://classicrank.com/photos/2.png", v: 0, m: 0, exp: Date.now() + 60_000
      },
      "secret"
    );
    for (const owner of ["web:one", "web:two"]) await claimVerifiedIgn(env, "Alpha", "Windia", owner);
    const get = async (ownerId: string, auth: Record<string, string> = {}) => {
      const token = await signVerifiedIgnToken(
        { ign: "Alpha", world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
        "secret"
      );
      const res = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/rooms/abcd1234", {
          headers: { ...auth, "X-Verified-Token": token }
        }),
        env
      );
      return (await res.json()) as { canManage: boolean };
    };

    expect((await get("web:two")).canManage).toBe(false);
    expect((await get("web:one", { Authorization: `Bearer ${session}` })).canManage).toBe(true);
    expect((await get("web:two")).canManage).toBe(true);
    const { state } = (await (await room().fetch("https://room.internal/state")).json()) as { state: RoomState };
    // The session token carries an older portrait, which must not replace the board's
    expect(state.leader).toMatchObject({ name: "DiscordName", avatar, maplePhotoUrl: photo, verifiedWorld: "Windia" });
    expect(state.spots[0]?.occupant).toMatchObject({ avatar, maplePhotoUrl: photo });
  });
});

describe("verified-IGN Leadership across Discord and Web", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("recognises live owners on either side and denies unproven or revoked callers", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
    const env = {
      DISCORD_PUBLIC_KEY: hex((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer),
      DISCORD_BOT_TOKEN: "secret",
      DISCORD_APPLICATION_ID: "app1"
    } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    for (const owner of ["web:one", "discord:42", "web:two"]) {
      expect((await claimVerifiedIgn(env, "Alpha", "Windia", owner)).ok).toBe(true);
    }
    const profile = (userId: string, verified: boolean) =>
      env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, ign: "Alpha", world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", verified, updatedAt: 1 })
      });
    await profile("42", true);
    await profile("7", false);
    const pass = (ownerId: string) =>
      signVerifiedIgnToken(
        { ign: "Alpha", world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
        "secret"
      );

    const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any, headers: res.headers };
    };
    const opened = await api("", {
      mapSlug: "pd3",
      ch: 1,
      world: "Windia",
      creator: { ign: "Alpha", verifiedToken: await pass("web:one") }
    });
    const code = opened.body.code as string;
    const session = { Authorization: `Bearer ${opened.body.sessionToken}` };
    expect((await api(`/${code}/action`, { action: "leave" }, session)).body.canManage).toBe(true);

    // Web leader is recognised on Discord; an unverified profile with the same IGN is not
    let seq = 0;
    const press = async (userId: string) => {
      const ts = String(Math.floor(Date.now() / 1000));
      const raw = JSON.stringify({
        id: `d${++seq}`, type: 3, token: "t", guild_id: "g1", channel_id: "c1",
        member: { user: { id: userId, username: userId }, permissions: "0" },
        data: { custom_id: `mq:w_${code}:manage` }
      });
      const sig = await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(ts + raw));
      const res = await worker.fetch(
        new Request("https://worker.test/interactions", {
          method: "POST",
          headers: { "X-Signature-Ed25519": hex(sig), "X-Signature-Timestamp": ts },
          body: raw
        }),
        env
      );
      return ((await res.json()) as { data: { content: string } }).data.content;
    };
    expect(await press("42")).toContain("Map Settings —");
    expect(await press("7")).toContain("Party Tools");

    // Second device with no room session
    const second = { "X-Verified-Token": await pass("web:two") };
    const seen = await api(`/${code}`, undefined, second);
    expect(seen.body.canManage).toBe(true);
    expect(seen.headers.get("Access-Control-Allow-Headers")).toContain("X-Verified-Token");
    expect(seen.body.state.leader.ign).toBe("Alpha");
    expect((await api(`/${code}`)).body.canManage).toBe(false);
    const edit = await api(`/${code}/action`, { action: "edit_ch", newCh: 3 }, second);
    expect(edit.body).toMatchObject({ ok: true, canManage: true, userId: null });
    expect(edit.body).not.toHaveProperty("sessionToken");
    expect(edit.body).not.toHaveProperty("leaderToken");
    expect((await api(`/${code}/action`, { action: "leave" }, second)).status).toBe(403);

    await releaseVerifiedIgn(env, "Alpha", "Windia", "web:two");
    expect((await api(`/${code}`, undefined, second)).body.canManage).toBe(false);
    const denied = await api(`/${code}/action`, { action: "edit_ch", newCh: 4 }, second);
    expect(denied.status).toBe(403);
    expect(denied.body.canManage).toBe(false);
  });
});

describe("web leaving ETA", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("authorises the occupant, Leader and verified cross-device Leader, and validates input", async () => {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    for (const owner of ["web:one", "web:two"]) await claimVerifiedIgn(env, "Alpha", "Windia", owner);
    const pass = (ownerId: string) =>
      signVerifiedIgnToken(
        { ign: "Alpha", world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
        "secret"
      );
    const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const opened = await api("", {
      mapSlug: "pd3",
      ch: 1,
      world: "Windia",
      creator: { ign: "Alpha", verifiedToken: await pass("web:one") }
    });
    const code = opened.body.code as string;
    expect(opened.body.state.spots[0].leavingAt).toBeNull();
    const leader = { Authorization: `Bearer ${opened.body.sessionToken}` };
    const leaderJoin = await api(
      `/${code}/action`,
      { action: "join" },
      { ...leader, "X-Verified-Token": await pass("web:one") }
    );
    await api(`/${code}/action`, { action: "seat_move", targetUserId: leaderJoin.body.userId, spotIndex: 0 }, leader);
    const joined = await api(`/${code}/action`, { action: "join", actor: { id: "web_beta", ign: "Beta" } });
    const beta = { Authorization: `Bearer ${joined.body.sessionToken}` };
    const act = (body: object, headers: Record<string, string> = {}) =>
      api(`/${code}/action`, { action: "set_eta", ...body }, headers);
    await api(`/${code}/action`, { action: "seat_move", targetUserId: joined.body.userId, spotIndex: 1 }, leader);

    const own = await act({ spotIndex: 1, minutes: 30 }, beta);
    expect(own.status).toBe(200);
    expect(own.body.state.spots[1].leavingAt).toBeGreaterThan(Date.now());
    expect(own.body.reply).toBe(`Set leave time for **${own.body.state.spots[1].label}** (**Beta**): leaving in ~30m.`);
    const denied = await act({ spotIndex: 0, minutes: 30 }, beta);
    expect(denied.status).toBe(403);
    expect(denied.body.reply).toContain("Only the seated player");
    expect((await act({ spotIndex: 1, minutes: 45 }, leader)).status).toBe(200);

    const second = { "X-Verified-Token": await pass("web:two") };
    const remote = await act({ spotIndex: 1, minutes: null }, second);
    expect(remote.body).toMatchObject({ ok: true, userId: null });
    expect(remote.body.state.spots[1].leavingAt).toBeNull();
    expect((await act({ spotIndex: 1, minutes: 5 })).status).toBe(401);
    expect((await act({ spotIndex: 1, minutes: 5 }, { "X-Verified-Token": "junk" })).status).toBe(403);

    for (const minutes of [-1, 721, 1.5, "NaN", undefined]) {
      expect((await act({ spotIndex: 1, minutes }, leader)).status).toBe(400);
    }
    for (const spotIndex of [undefined, 1.5, -1, 99, 2]) {
      expect((await act({ spotIndex, minutes: 5 }, leader)).status).toBe(400);
    }
    const short = await act({ spotIndex: 1, minutes: 1 }, leader);
    expect(short.body.reply).toContain("leaving in ~1m");

    // A panel drawn before a swap still names Beta on spot 1
    const betaId = joined.body.userId as string;
    const fresh = await act({ spotIndex: 1, minutes: 30, expectedOccupantId: betaId }, leader);
    expect(fresh.status).toBe(200);
    await api(`/${code}/action`, { action: "seat_move", targetUserId: betaId, spotIndex: 0 }, leader);
    const before = (await api(`/${code}`)).body.state.spots;
    const stale = await act({ spotIndex: 1, minutes: 5, expectedOccupantId: betaId }, leader);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ ok: false, error: expect.stringContaining("no longer on that spot") });
    expect((await api(`/${code}`)).body.state.spots).toEqual(before);
    for (const expectedOccupantId of ["  ", 5]) {
      expect((await act({ spotIndex: 1, minutes: 5, expectedOccupantId }, leader)).status).toBe(400);
    }

    await act({ spotIndex: 1, minutes: 720 }, leader);
    expect((await act({ spotIndex: 1, minutes: 0 }, leader)).body.state.spots[1].leavingAt).toBeNull();
  });
});

describe("web AFK Leader takeover and pass by IGN", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    clearClassicRankCache();
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/characters/offplatform")) {
          return Response.json({
            data: { world: "windia", name: "OffPlatform", level: 10, job: "Magician", photo: "https://classicrank.com/api/avatar/windia/OffPlatform" }
          });
        }
        if (url.includes("/api/avatar/windia/OffPlatform")) {
          return new Response(null, { status: 302, headers: { Location: "https://classicrank.com/photos/77.png" } });
        }
        // ClassicRank is down, except that it knows nobody called "Nobody"
        return Response.json({}, { status: url.includes("/characters/Nobody") ? 404 : 503 });
      })
    );
    const pass = (ign: string, ownerId: string) =>
      signVerifiedIgnToken({ ign, world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 }, "secret");
    const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const open = async (verifiedToken?: string) => {
      const res = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha", verifiedToken } });
      const code = res.body.code as string;
      const session = { Authorization: `Bearer ${res.body.sessionToken}` };
      const act = (body: unknown, headers: Record<string, string> = session) => api(`/${code}/action`, body, headers);
      const join = async (ign: string) => {
        const joined = await act({ action: "join", actor: { id: `web_${ign.toLowerCase()}`, ign } }, {});
        return { id: joined.body.userId as string, headers: { Authorization: `Bearer ${joined.body.sessionToken}` } };
      };
      return { code, session, act, join };
    };
    return { env, pass, api, open };
  }

  it("uses the public player ID to replace a web member in a full party without changing other seats", async () => {
    const { open } = await setup();
    const room = await open();
    const member = await room.join("Cipro");
    const seated = await room.act({ action: "seat_move", targetUserId: member.id, spotIndex: 0 });
    const spots = seated.body.state.spots;
    for (let i = 1; i < spots.length; i++) {
      const other = await room.act({ action: "add_guest", guest: { ign: "Guest" + i }, spotIndex: i });
      expect(other.body.ok).toBe(true);
    }
    const result = await room.act({ action: "replace_guest", spotIndex: 0,
      expectedOccupantId: spots[0].occupant.id, guest: { ign: "Fresh" } });
    expect(result.body.ok).toBe(true);
    expect(result.body.state.spots.map((s: { occupant: UserRef }) => s.occupant.ign))
      .toEqual(spots.map((_: unknown, i: number) => i === 0 ? "Fresh" : "Guest" + i));
    expect(result.body.state.queue).toEqual([]);
    expect(result.body.state.spotHistory.at(-1)).toMatchObject({ ign: "Cipro", reason: "replaced" });
  });

  it("requires a manager and both expected seats for a web replacement", async () => {
    const { open } = await setup();
    const room = await open();
    const mover = await room.join("Bravo");
    const other = await room.join("Charlie");
    await room.act({ action: "seat_move", targetUserId: mover.id, spotIndex: 0 });
    await room.act({ action: "seat_move", targetUserId: other.id, spotIndex: 1 });
    const action = { action: "seat_replace", targetUserId: mover.id, spotIndex: 1,
      expectedFromSpot: 0, expectedOccupantId: other.id };
    expect((await room.act({ ...action, expectedFromSpot: null })).status).toBe(400);
    expect((await room.act({ ...action, expectedOccupantId: "" })).status).toBe(400);
    expect((await room.act(action, mover.headers)).body.ok).toBe(false);
    expect((await room.act({ ...action, expectedOccupantId: mover.id })).body.ok).toBe(false);
    const result = await room.act(action);
    expect(result.body.ok).toBe(true);
    expect(result.body.state.spots[0].occupant).toBeNull();
    expect(result.body.state.spots[1].occupant.id).toBe(mover.id);
    expect(result.body.state.spotHistory.map((s: { reason: string }) => s.reason)).toEqual(["moved", "replaced"]);
  });

  it("runs the request, withdraw and Keep Leader flow for queued, seated and second-device verified participants", async () => {
    const { env, pass, open } = await setup();
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:one");
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:two");
    await claimVerifiedIgn(env, "Bravo", "Windia", "web:bravo");
    const room = await open(await pass("Alpha", "web:one"));
    const bravoJoin = await room.act(
      { action: "join", actor: { id: "web_bravo", ign: "Bravo" } },
      { "X-Verified-Token": await pass("Bravo", "web:bravo") }
    );
    const bravo = { id: bravoJoin.body.userId as string, headers: { Authorization: `Bearer ${bravoJoin.body.sessionToken}` } };
    const charlie = await room.join("Charlie");

    // A queued player can request Leadership even while the Leader is seated
    const queuedAsk = await room.act({ action: "claim_leader" }, bravo.headers);
    expect(queuedAsk.status).toBe(200);
    expect(queuedAsk.body.reply).toMatch(/transfers in ~(179|180)s unless/);
    expect(queuedAsk.body.state.pendingLeaderClaim.requester.id).toBe(bravo.id);
    expect((await room.act({ action: "claim_leader" }, bravo.headers)).status).toBe(409);
    expect((await room.act({ action: "cancel_leader_claim" }, charlie.headers)).status).toBe(403);
    // A second verified device for the same participant can withdraw the request without a room session
    const remoteCancel = await room.act(
      { action: "cancel_leader_claim" },
      { "X-Verified-Token": await pass("Bravo", "web:bravo") }
    );
    expect(remoteCancel.status).toBe(200);
    expect(remoteCancel.body.state.pendingLeaderClaim).toBeNull();

    // And a second verified device for a room participant can initiate a request without a room session
    await room.act({ action: "seat_move", spotIndex: 1, targetUserId: bravo.id });
    const remoteAsk = await room.act(
      { action: "claim_leader" },
      { "X-Verified-Token": await pass("Bravo", "web:bravo") }
    );
    expect(remoteAsk.status).toBe(200);
    expect(remoteAsk.body.state.pendingLeaderClaim.requester.id).toBe(bravo.id);

    // A second verified device for the Leader keeps the role without any room session
    const kept = await room.act({ action: "cancel_leader_claim" }, { "X-Verified-Token": await pass("Alpha", "web:two") });
    expect(kept.status).toBe(200);
    expect(kept.body.state.pendingLeaderClaim).toBeNull();
    expect(kept.body.state.leaderClaimCooldownUntil).toBeGreaterThan(Date.now());
    expect((await room.act({ action: "claim_leader" }, bravo.headers)).status).toBe(409);
  });

  it("passes to typed IGNs: room player, off-platform, unverified and verified owners", async () => {
    const { env, pass, api, open } = await setup();
    await claimVerifiedIgn(env, "DiscordGuy", "Windia", "discord:555");
    await claimVerifiedIgn(env, "WebGuy", "Windia", "web:guy");
    const passTo = async (targetIgn: string) => {
      const room = await open();
      const res = await room.act({ action: "pass_leader", targetIgn });
      expect(res.status).toBe(200);
      return { room, res, raw: await (await env.MAP_ROOMS.get(`web:${room.code}` as never).fetch("https://room.internal/state")).json() as { state: RoomState } };
    };

    const player = await open();
    const bravo = await player.join("Bravo");
    expect((await player.act({ action: "pass_leader", targetIgn: "Zed" }, bravo.headers)).status).toBe(403);
    expect((await player.act({ action: "pass_leader", targetIgn: "no spaces!" })).status).toBe(400);
    expect((await player.act({ action: "pass_leader", targetIgn: "BRAVO" })).body.state.leaderId).toBe(bravo.id);

    const off = await passTo("offplatform");
    expect(off.raw.state.leader).toMatchObject({ id: "ign_offplatform", ign: "OffPlatform", maplePhotoUrl: "https://classicrank.com/photos/77.png" });
    expect(off.raw.state.leader?.verified).toBeUndefined();

    const stranger = await passTo("Stranger");
    expect(stranger.raw.state.leaderId).toBe("ign_stranger");
    // Anyone may type that IGN into a web session; it must not hand them the room
    const impostor = await stranger.room.join("Stranger");
    expect((await api(`/${stranger.room.code}`, undefined, impostor.headers)).body.canManage).toBe(false);
    expect((await stranger.room.act({ action: "edit_ch", newCh: 3 }, impostor.headers)).body.ok).toBe(false);

    const discord = await passTo("discordguy");
    expect(discord.raw.state.leader).toMatchObject({ id: "555", verified: true, verifiedWorld: "Windia" });

    const web = await passTo("WebGuy");
    expect(web.raw.state.leader).toMatchObject({ id: "ign_webguy", verified: true, verifiedWorld: "Windia" });
    const proof = { "X-Verified-Token": await pass("WebGuy", "web:guy") };
    expect((await api(`/${web.room.code}`, undefined, proof)).body.canManage).toBe(true);
    expect((await web.room.act({ action: "edit_ch", newCh: 3 }, proof)).body.ok).toBe(true);
  });

  it("resolves a picked guest, including one who has since left", async () => {
    const { env, open } = await setup();
    await claimVerifiedIgn(env, "Buddy", "Windia", "discord:777");
    const room = await open();
    await room.act({ action: "add_guest", guest: { ign: "Buddy" } });
    await room.act({ action: "remove", targetUserId: "guest_buddy" });
    const res = await room.act({ action: "pass_leader", targetUserId: "guest_buddy" });
    expect(res.status).toBe(200);
    expect(res.body.state.leader).toMatchObject({ ign: "Buddy", verified: true });
    expect(res.body.state.leaderId).toMatch(/^p_/);
    expect(res.body.state.recentPlayers[0].ign).toBe("Buddy");
  });

  const stored = async (env: Env, code: string) =>
    ((await (await env.MAP_ROOMS.get(`web:${code}` as never).fetch("https://room.internal/state")).json()) as {
      state: RoomState;
    }).state;

  const blankRoom = () =>
    createRoom({
      roomId: "r", guildId: "g", channelId: "c", mapSlug: "pd3", mapName: "PD3", shortName: "PD3",
      ch: 1, world: "Windia", spots: resolvePreset("pd3")!.spots,
      creator: { id: "web_lead", name: "Alpha", ign: "Alpha", avatar: null }, now: 1
    });
  const person = (id: string, ign: string, extra: Partial<UserRef> = {}): UserRef =>
    ({ id, name: ign, ign, avatar: null, ...extra });
  const proven = { verified: true, verifiedWorld: "Windia" as const };

  it("never hands a typed, unproven IGN to an ambiguous, recent or cross-world player", async () => {
    const { env } = await setup();
    const resolve = async (queue: UserRef[], recent: UserRef[] = []) => {
      const room = blankRoom();
      room.queue = queue.map((user) => ({ user, joinedAt: 1 }));
      room.recentPlayers = recent;
      return resolveLeaderTarget(env, room, { ign: "Mallow" });
    };
    const placeholder = { targetUser: { id: "ign_mallow" } };

    expect(await resolve([person("web_fake", "Mallow"), person("guest_mallow", "Mallow")])).toMatchObject(placeholder);
    expect(await resolve([person("111", "Mallow"), person("web_fake", "Mallow")])).toMatchObject(placeholder);
    expect(await resolve([], [person("web_fake", "Mallow")])).toMatchObject(placeholder);
    expect(await resolve([], [person("111", "Mallow", { world: "Zenith" })])).toMatchObject(placeholder);
    expect(await resolve([person("111", "Mallow", { world: "Zenith" })])).toMatchObject(placeholder);

    const only = await resolve([person("111", "Mallow", proven)]);
    expect(only).toMatchObject({ targetUser: { id: "111" } });
    expect("targetUser" in only && only.targetUser.verified).toBeFalsy();
  });

  it("follows live ownership past a former owner in recents, and strips revoked proof", async () => {
    const { env } = await setup();
    const room = blankRoom();
    room.recentPlayers = [person("111", "Mallow", proven), person("web_new", "Mallow")];

    await claimVerifiedIgn(env, "Mallow", "Windia", "web:web_new");
    expect(await resolveLeaderTarget(env, room, { ign: "Mallow" })).toMatchObject({
      targetUser: { id: "web_new", ...proven }
    });
    const stale = await resolveLeaderTarget(env, room, { userId: "111" });
    expect("targetUser" in stale && stale.targetUser.verified).toBeFalsy();

    const passed = passLeader(room, (stale as { targetUser: UserRef }).targetUser, "web_lead", false, 2);
    expect(passed.ok).toBe(true);
    if (!passed.ok) return;
    expect(passed.state.leader?.verified).toBeUndefined();
    expect(passed.state.recentPlayers?.find((u) => u.id === "111")?.verified).toBeUndefined();

    await releaseVerifiedIgn(env, "Mallow", "Windia", "web:web_new");
    await claimVerifiedIgn(env, "Mallow", "Windia", "discord:222");
    expect(await resolveLeaderTarget(env, room, { ign: "Mallow" })).toMatchObject({
      targetUser: { id: "222", ...proven }
    });
  });

  it("rejects an IGN ClassicRank does not know, reserved creator IDs and non-numeric spots", async () => {
    const { api, open } = await setup();
    const room = await open();
    const typo = await room.act({ action: "pass_leader", targetIgn: "Nobody" });
    expect(typo.status).toBe(400);
    expect(typo.body.error).toBe('Character "Nobody" was not found in Windia on ClassicRank.');

    for (const id of ["ign_alpha", "guest_alpha", "123456789"]) {
      const res = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { id, ign: "Alpha" } });
      expect(res.status).toBe(400);
    }
    for (const x of [" ", true, [], "0.5"]) {
      const res = await api("", {
        mapSlug: "custom", ch: 1, world: "Windia", creator: { ign: "Alpha" }, spots: [{ label: "Top", x, y: 0.5 }]
      });
      expect(res.status).toBe(400);
      expect((await room.act({ action: "edit_spots", spots: [{ label: "Top", x, y: 0.5 }] })).status).toBe(400);
    }
  });

  it("answers 409 to cancelling nothing, and flags an ign_ Leader to the web client", async () => {
    const { open } = await setup();
    const room = await open();
    expect((await room.act({ action: "cancel_leader_claim" })).status).toBe(409);
    const res = await room.act({ action: "pass_leader", targetIgn: "Stranger" });
    expect(res.body.state.leaderIsIgnPlaceholder).toBe(true);
    expect(res.body.state.leaderId).toMatch(/^p_/);
  });

  it("re-checks a signed v1 session live, so it cannot seat one character twice", async () => {
    const { env, pass, open } = await setup();
    await claimVerifiedIgn(env, "Dup", "Windia", "web:web_first");
    await claimVerifiedIgn(env, "Dup", "Windia", "web:web_second");
    const room = await open();
    const enter = async (id: string) => {
      const res = await room.act(
        { action: "join", actor: { id, ign: "Dup", verifiedToken: await pass("Dup", `web:${id}`) } },
        {}
      );
      expect(res.status).toBe(200);
      return { Authorization: `Bearer ${res.body.sessionToken}` };
    };
    const second = await enter("web_second");
    expect((await room.act({ action: "leave" }, second)).status).toBe(200);
    const first = await enter("web_first");

    // No submitted IGN or fresh pass: only the token's `v: 1` says this session proved anything
    const again = await room.act({ action: "join" }, second);
    expect(again.body.reply).toContain("another device");

    expect((await room.act({ action: "leave" }, first)).status).toBe(200);
    await releaseVerifiedIgn(env, "Dup", "Windia", "web:web_first");
    expect((await room.act({ action: "join" }, first)).status).toBe(200);
    const entry = (await stored(env, room.code)).queue.find((q) => q.user.id === "web_first")!.user;
    expect(entry.verified).toBeUndefined();
  });

  it("passes to the typed character, not the other one its browser is playing", async () => {
    const { env } = await setup();
    await claimVerifiedIgn(env, "Alt", "Windia", "web:web_multi");
    await claimVerifiedIgn(env, "Two", "Windia", "web:web_multi");
    const room = blankRoom();
    room.spots[1]!.occupant = person("web_multi", "Alt", proven);
    room.recentPlayers = [person("web_multi", "Two", proven)];
    expect(await resolveLeaderTarget(env, room, { ign: "Two" })).toMatchObject({
      targetUser: { id: "ign_two", name: "Two", ign: "Two", ...proven }
    });
    expect(await resolveLeaderTarget(env, room, { ign: "alt" })).toMatchObject({ targetUser: { id: "web_multi" } });
  });

  it("returns 400 for creator and actor IDs that are not lowercase web_ strings", async () => {
    const { api, open } = await setup();
    const room = await open();
    for (const id of ["WEB_evil", ["web_arr"]]) {
      const created = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { id, ign: "Alpha" } });
      expect(created.status).toBe(400);
      expect((await room.act({ action: "join", actor: { id, ign: "Bravo" } }, {})).status).toBe(400);
    }
  });

  it("lets a signed verified session rejoin under its IGN without a fresh pass, while it still owns it", async () => {
    const { env, pass, open } = await setup();
    await claimVerifiedIgn(env, "Keeper", "Windia", "web:web_keeper");
    const room = await open();
    const joined = await room.act(
      { action: "join", actor: { id: "web_keeper", ign: "Keeper", verifiedToken: await pass("Keeper", "web:web_keeper") } },
      {}
    );
    const session = { Authorization: `Bearer ${joined.body.sessionToken}` };
    const rejoin = () => room.act({ action: "join", actor: { ign: "keeper" } }, session);

    await room.act({ action: "leave" }, session);
    expect((await rejoin()).status).toBe(200);
    expect((await stored(env, room.code)).queue[0]?.user.verified).toBe(true);

    await room.act({ action: "leave" }, session);
    await releaseVerifiedIgn(env, "Keeper", "Windia", "web:web_keeper");
    await claimVerifiedIgn(env, "Keeper", "Windia", "discord:999");
    expect((await rejoin()).status).toBe(403);
  });
});

describe("web request Durable Object hops", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function setup() {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    const rooms = createRoomNamespace(env);
    const hops: string[] = [];
    env.MAP_ROOMS = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: (url: string, init?: RequestInit) => {
          hops.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
          return rooms.get(name as never).fetch(url, init);
        }
      })
    } as unknown as DurableObjectNamespace;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    const api = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const count = (hop: string) => hops.filter((h) => h === hop).length;
    return { env, hops, api, count };
  }

  const pass = () =>
    signVerifiedIgnToken(
      { ign: "Alpha", world: "Windia", ownerId: "web:one", verifiedAt: Date.now(), exp: Date.now() + 60_000 },
      "secret"
    );

  it("skips the directory lookup for web rooms and signed room tokens", async () => {
    const { env, hops, api, count } = await setup();
    const opened = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha" } });
    const code = opened.body.code as string;
    hops.length = 0;
    expect((await api(`/${code}`)).status).toBe(200);
    const session = { Authorization: `Bearer ${opened.body.sessionToken}` };
    expect((await api(`/${code}/action`, { action: "edit_ch", newCh: 2 }, session)).status).toBe(200);
    expect(count("GET /directory")).toBe(0);
    expect((await api("/nosuchroom")).status).toBe(404);
    expect(count("GET /directory")).toBe(0);

    // A Discord-board code needs the directory only when no signed token names its room
    const signed = await signWebToken(
      { code: "dcabcdefghij", doName: "g1:c1", r: "r1", u: "42", name: "Alpha", m: 0, exp: Date.now() + 60_000 },
      env.DISCORD_BOT_TOKEN
    );
    await api("/dcabcdefghij", undefined, { Authorization: `Bearer ${signed}` });
    expect(count("GET /directory")).toBe(0);
    expect((await api("/dcabcdefghij")).status).toBe(404);
    expect(count("GET /directory")).toBe(1);
    hops.length = 0;
    expect((await api("/DCABCDEFGHIJ")).status).toBe(404);
    expect(hops).toEqual(["GET /directory"]);
  });

  it("answers 404, not a crash, to a non-string pass on a missing room", async () => {
    const { api } = await setup();
    expect((await api("/nosuchroom/action", { action: "join", verifiedToken: {} })).status).toBe(404);
  });

  it("retries a failed ownership read instead of remembering it as unclaimed", async () => {
    const { env, api, count } = await setup();
    for (const owner of ["web:one", "web:two"]) await claimVerifiedIgn(env, "Alpha", "Windia", owner);
    const opened = await api("", {
      mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha", verifiedToken: await pass() }
    });
    const get = env.MAP_ROOMS.get.bind(env.MAP_ROOMS);
    let failures = 1;
    env.MAP_ROOMS.get = ((name: never) => {
      const stub = get(name);
      return {
        fetch: (url: string, init?: RequestInit) =>
          url.includes("/verified-ign") && failures-- > 0
            ? stub.fetch(url, init).then(() => new Response("busy", { status: 503 }))
            : stub.fetch(url, init)
      };
    }) as unknown as DurableObjectNamespace["get"];
    const before = count("GET /verified-ign");

    // A second device with no session: only the live ownership read can let it manage
    const edit = await api(`/${opened.body.code}/action`, { action: "edit_ch", newCh: 2 }, {
      "X-Verified-Token": await pass()
    });
    expect(edit.status).toBe(200);
    expect(count("GET /verified-ign") - before).toBe(2);
  });

  it("reads a verified character's ownership once per request", async () => {
    const { env, hops, api, count } = await setup();
    await claimVerifiedIgn(env, "Alpha", "Windia", "web:one");
    const verifiedToken = await pass();
    const opened = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha", verifiedToken } });
    const code = opened.body.code as string;
    const headers = { Authorization: `Bearer ${opened.body.sessionToken}`, "X-Verified-Token": verifiedToken };
    for (const request of [
      () => api(`/${code}/action`, { action: "edit_ch", newCh: 2 }, headers),
      () => api(`/${code}`, undefined, headers),
      // No pass: only the session's `v: 1` asks for the live check
      () => api(`/${code}/action`, { action: "edit_ch", newCh: 3 }, { Authorization: headers.Authorization })
    ]) {
      hops.length = 0;
      expect((await request()).status).toBe(200);
      expect(count("GET /verified-ign")).toBe(1);
    }
  });
});

describe("direct Web entry into Discord-opened rooms", () => {
  afterEach(() => vi.unstubAllGlobals());

  const LEADER = "111111111111111111";
  const MEMBER = "222222222222222222";

  async function setup() {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    const rooms = new Map<string, MapRoomDO>();
    const sockets: Array<{ send: () => void; close: (code: number) => void }> = [];
    const outage = { ownership: false };
    const accepted = vi.fn();
    /** Lets a test act in the middle of a request, where a concurrent one could land. */
    const hooks: { room?: (body: string) => Promise<void>; discordPost?: () => Promise<Response | void> } = {};
    env.MAP_ROOMS = {
      idFromName: (name: string) => name,
      get: (name: string) => {
        let room = rooms.get(name);
        if (!room) {
          const { state } = createSqliteState();
          if (name === "g1:c1") state.getWebSockets = () => sockets as unknown as WebSocket[];
          state.acceptWebSocket = accepted;
          rooms.set(name, (room = new MapRoomDO(state, env)));
        }
        return {
          fetch: async (url: string, init?: RequestInit) => {
            if (outage.ownership && url.includes("/verified-ign?")) return new Response("busy", { status: 503 });
            await hooks.room?.(String(init?.body ?? ""));
            return room.fetch(new Request(url, init));
          }
        };
      }
    } as unknown as DurableObjectNamespace;
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!String(url).includes("discord.com")) return Response.json({}, { status: 404 });
        if (init?.method === "POST") {
          posted.push(String(init.body));
          const reply = await hooks.discordPost?.();
          if (reply) return reply;
        }
        return Response.json({ id: "900000000000000001" });
      })
    );
    const stub = () => env.MAP_ROOMS.get("g1:c1" as never);
    const command = (cmd: Record<string, unknown>) =>
      stub().fetch("https://room.internal/command", { method: "POST", body: JSON.stringify(cmd) });
    const rawState = async () =>
      ((await (await stub().fetch("https://room.internal/state")).json()) as { state: RoomState }).state;
    const preset = resolvePreset("pd3")!;
    const postBoard = (roomId: string) =>
      command({
        type: "open", interactionId: `open-${roomId}`, roomId, guildId: "g1", channelId: "c1",
        mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, ch: 1, world: "Windia",
        spots: preset.spots, creator: { id: LEADER, name: "Lead", ign: "Alpha", avatar: null },
        canAttachFiles: false
      });
    /** Opens a board in the channel and registers its link, as the first Open in Web click does. */
    const openBoard = async (roomId: string) => {
      await postBoard(roomId);
      const opened = await rawState();
      expect(opened).toMatchObject({ roomId, source: "discord", status: "active" });
      await upsertDirectoryEntry(env, opened, opened.webCode!, "g1:c1", false);
      return opened.webCode!;
    };
    const code = await openBoard("r1");

    const request = async (path: string, init: RequestInit = {}) => {
      const res = await worker.fetch(new Request(`https://queue.maplelounge.app/api/web/rooms/${path}`, init), env);
      return { status: res.status, body: (await res.json()) as any };
    };
    const api = (body: unknown, headers: Record<string, string> = {}) =>
      request(`${code}/action`, { method: "POST", headers, body: JSON.stringify(body) });
    const discordSession = async (u: string, ign: string, claims: { m?: 0 | 1; exp?: number } = {}) => ({
      Authorization: `Bearer ${await signWebToken(
        { code, doName: "g1:c1", r: "r1", u, name: ign, ign, m: 0, exp: Date.now() + 60_000, ...claims },
        "secret"
      )}`
    });
    const verified = async (ign: string, ownerId: string) => {
      await claimVerifiedIgn(env, ign, "Windia", ownerId);
      return {
        "X-Verified-Token": await signVerifiedIgnToken(
          { ign, world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
          "secret"
        )
      };
    };
    const flushPings = () => rooms.get("g1:c1")!.alarm();
    const closeBoard = () =>
      command({
        type: "close", interactionId: "close-r1", roomId: "r1", actorId: LEADER,
        actor: { id: LEADER, name: "Lead", avatar: null }, isMod: true
      });
    return {
      env, code, api, request, openBoard, postBoard, closeBoard, command, rawState, discordSession, verified, posted,
      flushPings, sockets, outage, accepted, hooks, stub
    };
  }

  /** Node cannot build a 101 response or a WebSocketPair, so stand in for both. */
  function stubWebSockets() {
    vi.stubGlobal("WebSocketPair", class {
      0 = {};
      1 = { send: () => {}, close: () => {} };
    });
    vi.stubGlobal("Response", class extends Response {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init?.status === 101 ? {} : init);
        if (init?.status === 101) Object.defineProperty(this, "status", { value: 101 });
      }
    });
  }

  it("reopens a closed board from the Web for the Leader only", async () => {
    const { api, code, request, closeBoard, rawState, discordSession, verified, env, sockets } = await setup();
    const sent: string[] = [];
    sockets.push({ send: ((p: string) => sent.push(p)) as unknown as () => void, close: () => {} });
    const member = await discordSession(MEMBER, "Bravo");
    const leader = await discordSession(LEADER, "Alpha");
    const proof = await verified("Alpha", "web:web_alpha");
    // A visit with both records the Leader's proof on the board
    await request(code, { headers: { ...leader, ...proof } });
    await closeBoard();

    for (const [headers, canManage] of [
      [leader, true],
      [await discordSession(MEMBER, "Bravo", { m: 1 }), true],
      [proof, true],
      [member, false],
      [{}, false]
    ] as const) {
      const got = await request(code, { headers });
      expect(got.body).toMatchObject({ canManage, state: { status: "closed" } });
    }

    const refused = await api({ action: "reopen" }, member);
    expect(refused.status).toBe(403);
    expect((await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } })).status).toBe(404);
    expect((await rawState()).status).toBe("closed");

    const reopened = await api({ action: "reopen" }, leader);
    expect(reopened.body).toMatchObject({ ok: true, canManage: true, state: { status: "active", roomId: "r1" } });
    expect(JSON.parse(sent.at(-1)!).state.status).toBe("active");
    expect(await lookupDirectoryEntry(env, code)).toMatchObject({
      status: "active", doName: "g1:c1", expiresAt: (await rawState()).expiresAt
    });
    expect((await api({ action: "reopen" }, leader)).body.ok).toBe(false);
  });

  it("never lets a superseded board's button reopen the newer room", async () => {
    const { postBoard, closeBoard, command, rawState } = await setup();
    await closeBoard();
    await postBoard("r2");
    const reopen = async (roomId: string, n: number) =>
      (await (await command({
        type: "reopen", interactionId: `re-${n}`, roomId, sourceMessageId: "900000000000000001",
        actorId: LEADER, isMod: true
      })).json()) as { ok: boolean; reply: string };

    expect(await reopen("r1", 1)).toMatchObject({ ok: false, reply: "That board is from an older map session." });
    expect(await rawState()).toMatchObject({ roomId: "r2", status: "active" });
    await command({ type: "close", interactionId: "close-r2", roomId: "r2", actorId: LEADER, isMod: true });
    expect((await reopen("r1", 2)).ok).toBe(false);
    expect((await rawState()).status).toBe("closed");
    expect((await reopen("r2", 3)).ok).toBe(true);
  });

  it("takes a new code on reopen when another room holds the old one", async () => {
    const { env, code, closeBoard, command, rawState } = await setup();
    await closeBoard();
    const before = await lookupDirectoryEntry(env, code);
    // Stands in for another channel holding the code: the next claim is refused
    const realGet = env.MAP_ROOMS.get.bind(env.MAP_ROOMS);
    let taken = false;
    env.MAP_ROOMS.get = ((name: never) => {
      const real = realGet(name);
      if (String(name) !== "global:web_directory") return real;
      return {
        fetch: async (url: string, init?: RequestInit) => {
          if (url.endsWith("/directory/claim") && !taken) {
            taken = true;
            return Response.json({ claimed: false });
          }
          return real.fetch(url, init);
        }
      };
    }) as typeof env.MAP_ROOMS.get;

    await command({ type: "reopen", interactionId: "re", roomId: "r1", actorId: LEADER, isMod: true });
    const reopened = await rawState();
    expect(reopened.webCode).not.toBe(code);
    expect(await lookupDirectoryEntry(env, reopened.webCode!)).toMatchObject({ doName: "g1:c1", status: "active" });
    expect(await lookupDirectoryEntry(env, code)).toEqual(before);
  });

  it("checks a Discord room code inside the object before accepting a socket", async () => {
    const { env, code, openBoard, closeBoard, rawState, accepted, hooks, stub } = await setup();
    stubWebSockets();
    const viaApi = (roomCode: string) =>
      worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms/${roomCode}/ws`, {
          headers: { Upgrade: "websocket", Origin: "https://maplelounge.app" }
        }),
        env
      );
    const direct = async (roomCode: string) =>
      (await stub().fetch(`https://room.internal/ws?discordCode=${roomCode}`)).status;

    expect((await viaApi(code)).status).toBe(101);
    expect(await direct(code)).toBe(101);

    await closeBoard();
    const during: number[] = [];
    hooks.discordPost = async () => {
      hooks.discordPost = undefined;
      expect((await rawState()).status).toBe("opening");
      accepted.mockClear();
      // Neither the previous board's code nor the channel's legacy code reaches the reservation
      during.push(await direct(code), await direct(buildDiscordWebRoomCode("g1", "c1")));
    };
    const nextCode = await openBoard("r2");
    expect(during).toEqual([404, 404]);
    expect(await direct(code)).toBe(404);
    const stale = await viaApi(code);
    expect(stale.status).toBe(404);
    expect(stale.headers.get("Access-Control-Allow-Origin")).toBe("https://maplelounge.app");
    expect(accepted).not.toHaveBeenCalled();
    expect((await viaApi(nextCode)).status).toBe(101);

    const web = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/rooms", {
        method: "POST",
        body: JSON.stringify({ mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Webby" } })
      }),
      env
    );
    const webCode = ((await web.json()) as { code: string }).code;
    await env.MAP_ROOMS.get(`web:${webCode}` as never).fetch("https://room.internal/command", {
      method: "POST",
      body: JSON.stringify({
        type: "attach_discord", interactionId: "a1", guildId: "g1", channelId: "c2", canAttachFiles: false
      })
    });
    expect((await viaApi(webCode)).status).toBe(101);
  });

  it("keeps a legacy channel code off a replacement board that is opening or failed to post", async () => {
    const { env, request, postBoard, closeBoard, rawState, hooks } = await setup();
    const legacy = buildDiscordWebRoomCode("g1", "c1");
    await upsertDirectoryEntry(env, await rawState(), legacy, "g1:c1", false);
    await closeBoard();

    const during: number[] = [];
    hooks.discordPost = async () => {
      hooks.discordPost = undefined;
      const reservation = await rawState();
      expect(reservation.status).toBe("opening");
      await upsertDirectoryEntry(env, reservation, reservation.webCode!, "g1:c1", false);
      during.push((await request(legacy)).status, (await request(reservation.webCode!)).status);
      return new Response("Missing Permissions", { status: 403 });
    };
    await postBoard("r2");

    expect(during).toEqual([404, 404]);
    expect(await rawState()).toMatchObject({ roomId: "r2", status: "closed" });
    const after = await request(legacy);
    expect(after.status).toBe(404);
    expect(after.body).not.toHaveProperty("state");
  });

  it("answers 404 when the board is replaced while a late Leader proof is saved", async () => {
    const { code, request, openBoard, closeBoard, rawState, discordSession, verified, hooks } = await setup();
    const headers = {
      ...(await discordSession(LEADER, "Alpha")),
      ...(await verified("Alpha", `discord:${LEADER}`))
    };
    hooks.room = async (body) => {
      if (!body.includes('"refresh_user"')) return;
      hooks.room = undefined;
      await closeBoard();
      await openBoard("r2");
    };
    const res = await request(code, { headers });
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("state");
    expect(res.body).not.toHaveProperty("canManage");
    const replacement = await rawState();
    expect(replacement.roomId).toBe("r2");
    expect(replacement.leader?.verifiedWorld).toBeUndefined();
  });

  it("mints nothing for an adopt_guest that links no seat", async () => {
    const { api, command, rawState, verified } = await setup();
    const expectNoSession = (res: { status: number; body: any }) => {
      expect(res.status).toBe(200);
      expect(res.body.reply).toBe("No matching guest slot to link.");
      expect(res.body.userId).toBeNull();
      expect(res.body).not.toHaveProperty("sessionToken");
    };

    const pass = await verified("Bravo", "web:web_bravo");
    expectNoSession(await api({ action: "adopt_guest", actor: { id: "web_bravo", ign: "Bravo" } }, pass));

    await command({
      type: "join", interactionId: "j1", roomId: "r1",
      actor: { id: MEMBER, name: "Member", ign: "Bravo", avatar: null, verified: true, verifiedWorld: "Windia" }
    });
    expectNoSession(await api({ action: "adopt_guest", actor: { id: "web_twin", ign: "Bravo" } }, pass));

    const joined = await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } });
    const refresh = await api(
      { action: "adopt_guest", actor: { id: "web_new", ign: "Charlie" } },
      { Authorization: `Bearer ${joined.body.sessionToken}`, ...(await verified("Charlie", "web:web_new")) }
    );
    expect(refresh.status).toBe(200);
    expect(refresh.body).not.toHaveProperty("sessionToken");
    expect(refresh.body.userId).toBe(joined.body.userId);
    expect((await rawState()).queue.map((q) => q.user.ign)).toEqual(["Bravo", "Newbie"]);
  });

  it("retires a room's code once the channel opens a replacement", async () => {
    const { code, api, request, openBoard, command, rawState, sockets } = await setup();
    const close = vi.fn();
    sockets.push({ send: () => {}, close });
    await command({
      type: "close", interactionId: "c1", roomId: "r1", actorId: LEADER,
      actor: { id: LEADER, name: "Lead", avatar: null }, isMod: true
    });
    const nextCode = await openBoard("r2");
    expect(nextCode).not.toBe(code);
    expect(close).toHaveBeenCalledWith(1012, "Room replaced");

    for (const res of [
      await api({ action: "join", actor: { id: "web_old", ign: "Oldlink" } }),
      await request(code),
      await request(`${code}/ws`, { headers: { Upgrade: "websocket" } })
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("This map queue is no longer active.");
    }
    expect((await rawState()).queue).toHaveLength(0);
    expect((await request(nextCode)).status).toBe(200);
  });

  it("sends an expired Discord link back to the board instead of seating a second copy", async () => {
    const { api, rawState, discordSession } = await setup();
    const expired = await discordSession(MEMBER, "Member", { m: 1, exp: Date.now() - 1000 });
    for (const action of ["join", "adopt_guest", "edit_ch"]) {
      const res = await api({ action, newCh: 2, actor: { id: "web_dupe", ign: "Member" } }, expired);
      expect(res.status).toBe(401);
      expect(res.body.error).toContain("Open in Web");
      expect(res.body).not.toHaveProperty("sessionToken");
    }
    expect((await rawState()).queue).toHaveLength(0);

    // A fresh link keeps the Discord ID and the Mod flag
    const fresh = await discordSession(MEMBER, "Member", { m: 1 });
    expect((await api({ action: "join" }, fresh)).status).toBe(200);
    expect((await api({ action: "edit_ch", newCh: 2 }, fresh)).status).toBe(200);
    expect(await rawState()).toMatchObject({ ch: 2, queue: [{ user: { id: MEMBER } }] });
  });

  it("fails closed while verified-IGN ownership cannot be read", async () => {
    const { api, rawState, verified, outage } = await setup();
    await verified("Delta", "web:owner");
    const before = await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } });
    outage.ownership = true;
    for (const [body, headers] of [
      [{ action: "join", actor: { id: "web_thief", ign: "Delta" } }, {}],
      [{ action: "join", actor: { id: "web_new", ign: "Delta" } }, { Authorization: `Bearer ${before.body.sessionToken}` }]
    ] as const) {
      const res = await api(body, headers);
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("Could not verify IGN ownership right now. Please try again.");
      expect(res.body).not.toHaveProperty("sessionToken");
    }
    expect((await rawState()).queue.map((q) => q.user.ign)).toEqual(["Newbie"]);
  });

  it("re-checks ownership when a Web session changes IGN", async () => {
    const { api, rawState, verified } = await setup();
    await verified("Delta", "web:owner");
    const joined = await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } });
    const session = { Authorization: `Bearer ${joined.body.sessionToken}` };
    await api({ action: "leave" }, session);
    expect((await api({ action: "join", actor: { ign: "Delta" } }, session)).status).toBe(403);
    const renamed = await api({ action: "join", actor: { ign: "Renamed" } }, session);
    expect(await verifyWebToken(renamed.body.sessionToken, "secret")).toMatchObject({ u: "web_new", ign: "Renamed" });
    expect((await rawState()).queue[0]!.user).toMatchObject({ id: "web_new", ign: "Renamed" });
  });

  it("keeps Windia and Zenith ownership apart", async () => {
    const { env, api } = await setup();
    const zenith = async (ign: string) => ({
      "X-Verified-Token": await signVerifiedIgnToken(
        { ign, world: "Zenith", ownerId: "web:web_zen", verifiedAt: Date.now(), exp: Date.now() + 60_000 },
        "secret"
      )
    });
    await claimVerifiedIgn(env, "Golf", "Zenith", "web:web_zen");
    await claimVerifiedIgn(env, "Hotel", "Windia", "web:owner");
    // A Zenith proof says nothing about the Windia character of the same name
    const golf = await api({ action: "join", actor: { id: "web_zen", ign: "Golf" } }, await zenith("Golf"));
    expect(await verifyWebToken(golf.body.sessionToken, "secret")).toMatchObject({ v: 0 });
    expect((await api({ action: "join", actor: { id: "web_zz", ign: "Hotel" } }, await zenith("Hotel"))).status).toBe(403);
  });

  it("issues a room session to a new Web player, who can then set a preference and leave", async () => {
    const { code, api, rawState } = await setup();
    const joined = await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } });
    expect(joined.status).toBe(200);
    expect(joined.body.userId).toMatch(/^p_/);
    expect(await verifyWebToken(joined.body.sessionToken, "secret")).toMatchObject({
      code, doName: "g1:c1", r: "r1", u: "web_new", ign: "Newbie", v: 0, m: 0
    });

    // Knowing a participant's ID is not enough to become them
    expect((await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } })).status).toBe(401);
    expect((await api({ action: "leave", actor: { id: "web_new" } })).status).toBe(401);

    const session = { Authorization: `Bearer ${joined.body.sessionToken}` };
    expect((await api({ action: "set_pref", preferredSpots: [1] }, session)).status).toBe(200);
    expect((await rawState()).queue[0]).toMatchObject({ preferredSpots: [1], user: { id: "web_new" } });
    expect((await api({ action: "leave" }, session)).status).toBe(200);
    expect((await rawState()).queue).toHaveLength(0);
  });

  it("accepts optional guest durations on queue entry and direct seating, and starts the timer at seating", async () => {
    const { api, discordSession, rawState } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const add = { action: "add_guest", guest: { ign: "Guest" }, preferredSpots: [1] };
    for (const trainMinutes of [-5, 1.5, 721, "90"]) {
      expect((await api({ ...add, trainMinutes }, leader)).status).toBe(400);
    }
    expect((await api({ ...add, trainMinutes: 90 }, await discordSession(MEMBER, "Other"))).body.ok).toBe(false);
    expect((await rawState()).queue).toHaveLength(0);
    const availableAt = Date.now() + 45 * 60_000;
    const queued = await api({ ...add, trainMinutes: 90, availableAt }, leader);
    expect(queued.body.state.queue[0].availableAt).toBe(availableAt);
    expect(queued.body.state.queue[0]).toMatchObject({ trainMinutes: 90, preferredSpots: [1] });
    expect((await api({ ...add, preferredSpots: [0] }, leader)).body.state.queue[0].trainMinutes).toBe(90);
    const seat = { action: "seat_move", targetUserId: "guest_guest", spotIndex: 1 };
    expect((await api(seat, leader)).status).toBe(400);
    expect((await api({ ...seat, allowEarly: true }, leader)).status).toBe(200);
    const seated = (await rawState()).spots[1]!;
    expect(seated.leavingAt).toBe(seated.seatedAt! + 90 * 60_000);
    expect((await api({ action: "add_guest", guest: { ign: "Second" }, spotIndex: 0, trainMinutes: 45 }, leader)).status).toBe(200);
    const direct = (await rawState()).spots[0]!;
    expect(direct.leavingAt).toBe(direct.seatedAt! + 45 * 60_000);
  });

  it("replaces one named occupant with a fresh IGN and rejects stale, duplicate or unauthorized changes", async () => {
    const { api, discordSession, rawState } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const member = await discordSession(MEMBER, "Other");
    const first = await api({ action: "add_guest", guest: { ign: "Cipro" }, spotIndex: 0, trainMinutes: 90 }, leader);
    const expectedOccupantId = first.body.state.spots[0].occupant.id;
    await api({ action: "add_guest", guest: { ign: "Waiting" }, preferredSpots: [0] }, leader);
    const before = await rawState();
    const replace = { action: "replace_guest", expectedOccupantId, spotIndex: 0, guest: { ign: "NewPlayer" }, trainMinutes: 30 };
    expect((await api(replace, member)).body.ok).toBe(false);
    expect((await api({ ...replace, expectedOccupantId: null }, leader)).status).toBe(400);
    expect((await api({ ...replace, spotIndex: null }, leader)).status).toBe(400);
    expect((await api({ ...replace, spotIndex: 1 }, leader)).body.ok).toBe(false);
    expect((await api({ ...replace, action: "add_guest" }, leader)).body.ok).toBe(false);
    for (const ign of ["cipro", "Waiting", "!!!"]) {
      expect((await api({ ...replace, guest: { ign } }, leader)).body.ok).toBe(false);
    }
    expect((await rawState()).revision).toBe(before.revision);
    expect((await api(replace, leader)).body.ok).toBe(true);
    expect((await api({ ...replace, guest: { ign: "Late" } }, leader)).body.ok).toBe(false);
    const after = await rawState();
    expect(after.revision).toBe(before.revision + 1);
    expect(after.spots[0]!.occupant?.ign).toBe("NewPlayer");
    expect(after.spots[0]!.leavingAt).toBe(after.spots[0]!.seatedAt! + 30 * 60_000);
    expect(after.spotHistory?.at(-1)).toMatchObject({ ign: "Cipro", reason: "replaced", spotIndex: 0 });
    expect(after.queue).toEqual(before.queue);
  });

  it("only lets managers edit waiting guests and rejects edits after a guest is claimed", async () => {
    const { api, rawState, discordSession, verified } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const member = await discordSession(MEMBER, "Member");
    await api({ action: "add_guest", guest: { ign: "Guest" }, preferredSpots: [1] }, leader);
    const before = (await rawState()).queue[0]!;
    const edit = { action: "set_guest_train", targetUserId: before.user.id, trainMinutes: 45 };
    expect((await api(edit, member)).body.ok).toBe(false);
    expect((await api({ ...edit, trainMinutes: 999 }, leader)).status).toBe(400);
    expect((await rawState()).queue[0]!.trainMinutes).toBeUndefined();
    expect((await api(edit, leader)).status).toBe(200);
    expect((await rawState()).queue[0]).toEqual({ ...before, trainMinutes: 45 });
    expect((await api({ ...edit, trainMinutes: null }, leader)).status).toBe(200);
    expect((await rawState()).queue[0]).toEqual(before);
    const claim = await api({ action: "adopt_guest", actor: { id: "web_guest", ign: "Guest" } },
      await verified("Guest", "web:web_guest"));
    expect(claim.status).toBe(200);
    expect((await api(edit, leader)).body.ok).toBe(false);
    expect((await api({ ...edit, targetUserId: claim.body.userId }, leader)).body.ok).toBe(false);
    expect((await rawState()).queue[0]!.trainMinutes).toBeUndefined();
  });

  it("separates manager capabilities from membership and invalidates old sessions on rotate, disable and close", async () => {
    const { api, discordSession, rawState, code, request, command } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const member = await discordSession(MEMBER, "Bravo");
    expect((await api({ action: "manager_share" }, member)).status).toBe(403);
    const share = async (action = "manager_share") => (await api({ action }, leader)).body.managerCode;
    const redeem = async (managerCode: string) => api({ action: "manager_redeem", managerCode });
    const secret = await share();
    expect(secret).toHaveLength(16);
    expect(await share()).toBe(secret);
    expect((await redeem(code)).status).toBe(403);
    const first = await redeem(secret);
    expect(first.body.managerToken).toBeTruthy();
    expect(first.body.sessionToken).toBeUndefined();
    const grant = { "X-Manager-Token": first.body.managerToken };
    const view = await request(code, { headers: grant });
    expect(view.body).toMatchObject({ canManage: true, managerOnly: true, userId: null, isMod: false });
    expect(JSON.stringify(view.body)).not.toContain(secret);
    expect(view.body.state.managerDiscordIds).toBeUndefined();
    const edit = { action: "edit_ch", newCh: 6 };
    expect((await api({ ...edit, managerGrantVersion: view.body.state.managerVersion }, member)).body.ok).toBe(false);
    expect((await api(edit, grant)).body.state.ch).toBe(6);
    expect((await api({ action: "add_guest", guest: { ign: "Guest" }, trainMinutes: 30 }, grant)).body.ok).toBe(true);
    expect((await api({ action: "seat_move", targetUserId: "guest_guest", spotIndex: 1 }, grant)).body.ok).toBe(true);
    expect((await api({ action: "replace_guest", expectedOccupantId: "guest_guest", spotIndex: 1, guest: { ign: "Fresh" } }, grant)).body.ok).toBe(true);
    expect((await api({ action: "remove", targetUserId: "guest_fresh" }, grant)).body.ok).toBe(true);
    for (const action of ["pass_leader", "step_down_leader", "close", "manager_share", "manager_revoke", "manager_rotate"]) {
      expect((await api({ action, targetUserId: MEMBER }, { ...member, ...grant })).body.ok, action).toBe(false);
    }
    const replacement = await share("manager_rotate");
    edit.newCh = 9;
    expect(replacement).not.toBe(secret);
    expect((await redeem(secret)).status).toBe(403);
    for (const headers of [grant, { ...member, ...grant }]) {
      expect(await api(edit, headers)).toMatchObject({ status: 403, body: { ok: false, canManage: false } });
    }
    expect(await (await command({ type: "edit_ch", newCh: 8, actorId: "web_old", roomId: "r1", isMod: false,
      managerGrantVersion: view.body.state.managerVersion, interactionId: "web:stale" })).json()).toMatchObject({
        ok: false, state: { managerVersion: (await rawState()).managerVersion }
      });
    const second = { "X-Manager-Token": (await redeem(replacement)).body.managerToken };
    expect((await api(edit, second)).body.ok).toBe(true);
    await share("manager_revoke");
    edit.newCh = 10;
    expect((await api(edit, second)).body.ok).toBe(false);
    const third = await share();
    expect((await api({ action: "close" }, leader)).body.ok).toBe(true);
    expect((await rawState()).managerVersion).toBeUndefined();
    expect((await api({ action: "reopen" }, leader)).body.ok).toBe(true);
    expect((await redeem(third)).status).toBe(403);
  });

  it("revokes both interfaces on leadership handoff and keeps Discord IDs off the web", async () => {
    const { api, discordSession, code, request, rawState, command } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const member = await discordSession(MEMBER, "Bravo");
    const issued = await api({ action: "manager_share" }, leader);
    const guest = { id: MEMBER, name: "Bravo", ign: "Bravo", avatar: null };
    await command({ type: "manager_access", operation: "manager_redeem", discordId: MEMBER, actor: guest,
      roomId: "r1", expectedVersion: issued.body.state.managerVersion, interactionId: "discord-code", isMod: false });
    const view = await request(code, { headers: member });
    expect(view.body).toMatchObject({ canManage: true, managerOnly: true, managerDiscord: true, isMod: false });
    expect(view.body.state.managerDiscordIds).toBeUndefined();
    const web = await api({ action: "manager_redeem", managerCode: issued.body.managerCode });
    const grant = { "X-Manager-Token": web.body.managerToken };
    expect((await api({ action: "join" }, member)).body.ok).toBe(true);
    expect((await api({ action: "pass_leader", targetUserId: MEMBER }, leader)).body.ok).toBe(true);
    const latest = await rawState();
    expect(latest.managerVersion).toBeUndefined();
    expect(latest.managerDiscordIds).toBeUndefined();
    expect((await api({ action: "edit_ch", newCh: 4 }, grant)).body.ok).toBe(false);
    expect((await api({ action: "manager_share" }, member)).body.ok).toBe(true);
  });

  it("allows cover for an unverified occupant after losing the room token without reclaiming the requester ID", async () => {
    const { api, discordSession, rawState, posted, flushPings, verified } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const actor = { id: "web_returning", ign: "Requestor" };
    expect((await api({ action: "join", actor })).status).toBe(200);
    expect((await api({ action: "add_guest", guest: { ign: "Guest" }, spotIndex: 1 }, leader)).status).toBe(200);
    const before = await rawState();
    const cover = { action: "request_cover", spotIndex: 1, actor };
    const result = await api(cover);
    expect(result.status, result.body.error).toBe(200);
    expect(result.body).toMatchObject({ userId: null, canManage: false });
    expect(result.body).not.toHaveProperty("sessionToken");
    expect(result.body).not.toHaveProperty("leaderToken");
    await flushPings();
    expect(posted.filter(p => p.includes("@here") && p.includes("Requestor"))).toHaveLength(1);
    const after = await rawState();
    expect(after.queue).toEqual(before.queue);
    expect(after.spots[1]!.occupant).toEqual(before.spots[1]!.occupant);
    expect((await api(cover)).status).toBe(429);
    expect((await api({ action: "join", actor })).status).toBe(401);
    const pass = await verified(actor.ign, "web:web_returning");
    expect((await api({ ...cover, spotIndex: 0 })).status).toBe(403);
    const proven = await api({ ...cover, spotIndex: 0 }, pass);
    expect(proven.status).toBe(200);
    expect(proven.body).not.toHaveProperty("sessionToken");
  });

  it("lets a verified player join or adopt their guest seat by code alone", async () => {
    const { api, rawState, discordSession, verified } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    expect((await api({ action: "add_guest", guest: { ign: "Bravo" }, spotIndex: 1 }, leader)).status).toBe(200);

    const adopted = await api({ action: "adopt_guest", actor: { id: "web_bravo", ign: "Bravo" } }, await verified("Bravo", "web:web_bravo"));
    expect(adopted.status).toBe(200);
    expect(await verifyWebToken(adopted.body.sessionToken, "secret")).toMatchObject({ u: "web_bravo", v: 1, r: "r1" });
    expect((await rawState()).spots[1]!.occupant).toMatchObject({ id: "web_bravo", verified: true });

    const joined = await api({ action: "join", actor: { id: "web_charlie", ign: "Charlie" } }, await verified("Charlie", "web:web_charlie"));
    expect(await verifyWebToken(joined.body.sessionToken, "secret")).toMatchObject({ u: "web_charlie", v: 1 });
  });

  it("refuses someone else's verified IGN and a second entry for a player already in from Discord", async () => {
    const { api, command, rawState, verified } = await setup();
    const pass = await verified("Delta", `discord:${MEMBER}`);
    const stolen = await api({ action: "join", actor: { id: "web_thief", ign: "Delta" } });
    expect(stolen.status).toBe(403);
    expect(stolen.body).not.toHaveProperty("sessionToken");

    await command({
      type: "join", interactionId: "j1", roomId: "r1",
      actor: { id: MEMBER, name: "Member", ign: "Delta", avatar: null, verified: true, verifiedWorld: "Windia" }
    });
    const twin = await api({ action: "join", actor: { id: "web_twin", ign: "Delta" } }, pass);
    expect(twin.body.ok).toBe(false);
    expect(twin.body.reply).toContain("from another device");
    expect(twin.body).not.toHaveProperty("sessionToken");
    expect((await rawState()).queue.map((q) => q.user.id)).toEqual([MEMBER]);
  });

  it("keeps a Discord session's own identity on join and issues it no new token", async () => {
    const { api, rawState, discordSession } = await setup();
    const res = await api(
      { action: "join", actor: { id: "web_other", ign: "Other" } },
      await discordSession(MEMBER, "Member")
    );
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("sessionToken");
    expect((await rawState()).queue.map((q) => q.user.id)).toEqual([MEMBER]);
  });

  it("notifies the Discord channel when offering a spot to a Web player (pinging linked Discord profiles without <@web_>)", async () => {
    const { env, api, command, rawState, discordSession, posted, flushPings } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const web = await api({ action: "join", actor: { id: "web_new", ign: "Newbie" } });
    const offered = await api({ action: "fill", spotIndex: 1, targetUserId: web.body.userId }, leader);
    expect(offered.body.ok).toBe(true);
    await flushPings();
    expect((await rawState()).spots[1]!.pendingOffer?.user.id).toBe("web_new");
    expect(posted.join("\n")).not.toContain("<@web_");
    expect(posted.join("\n")).toContain("**Newbie** your spot is up on");

    // A Web player whose IGN is linked to a Discord member in this guild gets a real Discord mention
    const LINKED_DISCORD = "444444444444444444";
    await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: LINKED_DISCORD, ign: "LinkedWeb", world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", verified: true, updatedAt: 1 })
    });
    const linked = await api({ action: "join", actor: { id: "web_linked", ign: "LinkedWeb" } });
    await api({ action: "fill", spotIndex: 2, targetUserId: linked.body.userId }, leader);
    await flushPings();
    expect(posted.join("\n")).toContain(`<@${LINKED_DISCORD}> your spot is up on`);
    expect(posted.join("\n")).not.toContain("<@web_");

    // Control: a Discord member offered a spot on the same board is pinged directly
    await command({ type: "join", interactionId: "j1", roomId: "r1", actor: { id: MEMBER, name: "Member", avatar: null } });
    await api({ action: "fill", spotIndex: 3, targetUserId: MEMBER }, leader);
    await flushPings();
    expect(posted.join("\n")).toContain(`<@${MEMBER}> your spot is up`);
    expect(posted.join("\n")).not.toContain("<@web_");
  });

  it("pings the Leader in Discord when someone requests Leadership", async () => {
    const { api, discordSession, posted, flushPings } = await setup();
    const web = await api({ action: "join", actor: { id: "web_req", ign: "Requester" } });
    const asked = await api(
      { action: "claim_leader" },
      { Authorization: `Bearer ${web.body.sessionToken}` }
    );
    expect(asked.body.ok).toBe(true);
    await flushPings();
    expect(posted.join("\n")).toContain(`<@${LEADER}> — **Requester** requested Party Leadership`);
    // Cancelling cleans up and does not re-send
    const leader = await discordSession(LEADER, "Alpha");
    expect((await api({ action: "cancel_leader_claim" }, leader)).body.ok).toBe(true);
  });

  it("hands an occupied spot to a Web player once they claim the pre-offer", async () => {
    const { api, rawState, discordSession } = await setup();
    const leader = await discordSession(LEADER, "Alpha");
    const first = await api({ action: "join", actor: { id: "web_first", ign: "First" } });
    await api({ action: "fill", spotIndex: 1, targetUserId: first.body.userId }, leader);
    await api({ action: "claim", spotIndex: 1 }, { Authorization: `Bearer ${first.body.sessionToken}` });
    const next = await api({ action: "join", actor: { id: "web_next", ign: "Nextup" } });
    const offered = await api({ action: "fill", spotIndex: 1, targetUserId: next.body.userId }, leader);
    expect(offered.body.ok).toBe(true);
    expect((await rawState()).spots[1]).toMatchObject({
      occupant: { id: "web_first" },
      pendingOffer: { user: { id: "web_next" } }
    });

    const claim = await api({ action: "claim", spotIndex: 1 }, { Authorization: `Bearer ${next.body.sessionToken}` });
    expect(claim.body.ok).toBe(true);
    const state = await rawState();
    expect(state.spots[1]).toMatchObject({ occupant: { id: "web_next" }, pendingOffer: null });
    expect(state.spotHistory?.at(-1)).toMatchObject({ ign: "First", reason: "replaced" });
  });

  it("still requires a session or verified Leader proof for privileged actions", async () => {
    const { api, rawState, verified } = await setup();
    const stranger = await verified("Echo", "web:web_echo");
    const before = await rawState();
    for (const body of [
      { action: "remove", targetUserId: LEADER },
      { action: "seat_move", targetUserId: LEADER, spotIndex: 1 },
      { action: "close" },
      { action: "edit_ch", newCh: 2 },
      { action: "add_guest", guest: { ign: "Foxtrot" } }
    ]) {
      const anonymous = await api({ ...body, actor: { id: "web_x", ign: "Alpha" } });
      expect(anonymous.status).toBe(401);
      expect(anonymous.body.error).toContain("A signed room session is required");
      expect((await api(body, stranger)).status).toBe(403);
    }
    expect(await rawState()).toEqual(before);
  });

  it("sends spot history without raw IDs on GET, /action and the WebSocket", async () => {
    const { code, api, command, request, env, discordSession, sockets } = await setup();
    const sent: string[] = [];
    const capture = ((payload: string) => sent.push(payload)) as unknown as () => void;
    sockets.push({ send: capture, close: () => {} });
    expect((await request(code)).body.state.spotHistory).toEqual([]);

    await command({ type: "join", interactionId: "j0", roomId: "r1", actor: { id: LEADER, name: "Alpha", ign: "Alpha", avatar: null } });
    await command({ type: "seat_move", interactionId: "s0", roomId: "r1", targetUserId: LEADER, spotIndex: 0, actorId: LEADER, isMod: false });
    const left = await api({ action: "leave" }, await discordSession(LEADER, "Alpha"));
    const stint = { ign: "Alpha", maplePhotoUrl: null, spotIndex: 0, reason: "left" };
    const fetched = await request(code);
    const broadcast = JSON.parse(sent.at(-1)!);

    stubWebSockets();
    vi.stubGlobal("WebSocketPair", class {
      0 = {};
      1 = { send: capture, close: () => {} };
    });
    await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms/${code}/ws`, {
        headers: { Upgrade: "websocket", Origin: "https://maplelounge.app" }
      }),
      env
    );
    const greeting = JSON.parse(sent.at(-1)!);

    for (const state of [left.body.state, fetched.body.state, broadcast.state, greeting.state]) {
      expect(state.spotHistory).toEqual([expect.objectContaining(stint)]);
      expect(JSON.stringify(state)).not.toContain(LEADER);
    }
    expect(Object.keys(fetched.body.state.spotHistory[0]).sort()).toEqual(
      ["endedAt", "ign", "maplePhotoUrl", "reason", "spotIndex", "spotLabel", "startedAt"]
    );
  });
});

describe("web seated spot-hopping", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("queues a seated player, cancels only their offer, and validates scope", async () => {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    const api = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const opened = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha" } });
    const action = `/${opened.body.code}/action`;
    const leader = { Authorization: `Bearer ${opened.body.sessionToken}` };
    const seatedJoin = await api(action, { action: "join" }, leader);
    const me = seatedJoin.body.userId as string;
    await api(action, { action: "seat_move", targetUserId: me, spotIndex: 0 }, leader);

    const joined = await api(action, { action: "join" }, leader);
    expect(joined.body.state.queue[0].preferredSpots).toEqual([1, 2, 3, 4]);
    await api(action, { action: "fill", spotIndex: 1, targetUserId: me }, leader);
    expect((await api(action, { action: "remove", targetUserId: me, scope: "nope" }, leader)).status).toBe(400);
    const cancelled = await api(action, { action: "remove", targetUserId: me, scope: "offer" }, leader);
    expect(cancelled.body.state.spots[1].pendingOffer).toBeNull();
    expect(cancelled.body.state.spots[0].occupant.id).toBe(me);

    const swapped = await api(action, { action: "join", actor: { ign: "Beta" }, preferredSpots: [1] }, leader);
    expect(swapped.body).toMatchObject({ ok: false });
    expect(JSON.stringify(swapped.body)).toContain("switch characters");
    expect(swapped.body.sessionToken).toBeUndefined();

    await api(action, { action: "join", actor: { ign: "alpha" } }, leader);
    const left = await api(action, { action: "leave", scope: "queue" }, leader);
    expect(left.body.state.queue).toHaveLength(0);
    expect(left.body.state.spots[0].occupant.id).toBe(me);
  });
});

describe("web trainMinutes and queue reordering", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("persists trainMinutes on join/set_pref, validates bounds, and reorders waiters by opaque ID", async () => {
    const env = { DISCORD_BOT_TOKEN: "secret" } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    const api = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body)
        }),
        env
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const opened = await api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha" } });
    const action = `/${opened.body.code}/action`;
    const leader = { Authorization: `Bearer ${opened.body.sessionToken}` };

    const invalid = await api(action, { action: "join", actor: { id: "web_bad", ign: "Bad" }, trainMinutes: 9999 });
    expect(invalid.status).toBe(400);

    for (const availableAt of [-1, Date.now() + 26 * 3600000, "18:00"]) {
      expect((await api(action, { action: "join", actor: { id: "web_bad", ign: "Bad" }, availableAt })).status).toBe(400);
    }
    const availableAt = Date.now() + 900000;
    const p1 = await api(action, { action: "join", actor: { id: "web_b1", ign: "Bravo" }, preferredSpots: [0], trainMinutes: 90, availableAt });
    expect(p1.status).toBe(200);
    expect(p1.body.state.queue[0]).toMatchObject({ preferredSpots: [0], trainMinutes: 90 });
    const p1Auth = { Authorization: `Bearer ${p1.body.sessionToken}` };

    const updated = await api(action, { action: "set_pref", trainMinutes: 180 }, p1Auth);
    expect(updated.status).toBe(200);
    expect(updated.body.state.queue[0]).toMatchObject({ preferredSpots: [0], trainMinutes: 180, availableAt });
    const elapsed = await api(action, { action: "set_pref", availableAt: Date.now() - 1000 }, p1Auth);
    expect(elapsed.status).toBe(200);
    expect(elapsed.body.state.queue[0].availableAt).toBeUndefined();
    await api(action, { action: "set_pref", availableAt }, p1Auth);
    const cleared = await api(action, { action: "set_pref", availableAt: null }, p1Auth);
    expect(cleared.body.state.queue[0]).toMatchObject({ preferredSpots: [0], trainMinutes: 180, joinedAt: p1.body.state.queue[0].joinedAt });
    expect(cleared.body.state.queue[0].availableAt).toBeUndefined();

    const p2 = await api(action, { action: "join", actor: { id: "web_c2", ign: "Charlie" }, preferredSpots: [0] });
    expect(p2.status).toBe(200);
    const bravoId = p2.body.state.queue[0].user.id;
    const charlieId = p2.body.state.queue[1].user.id;

    // Non-leader cannot reorder
    const denied = await api(
      action,
      { action: "reorder_queue", targetUserId: charlieId, anchorUserId: bravoId, position: "before" },
      p1Auth
    );
    expect(denied.body.ok).toBe(false);

    // Leader reorders Charlie before Bravo
    const reordered = await api(
      action,
      { action: "reorder_queue", targetUserId: charlieId, anchorUserId: bravoId, position: "before" },
      leader
    );
    expect(reordered.status).toBe(200);
    expect(reordered.body.state.queue.map((q: any) => q.user.ign)).toEqual(["Charlie", "Bravo"]);
  });
});
