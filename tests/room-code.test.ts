import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { resolvePreset } from "../src/presets.ts";
import { generateDiscordRoomCode, generateWebRoomCode } from "../src/state.ts";
import type { Env, RoomState } from "../src/types.ts";
import { extractWebRoomCode, lookupDirectoryEntry, upsertDirectoryEntry } from "../src/web-api.ts";
import { createRoomNamespace } from "./shims/sqlite-state.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Makes the next code generations spell these letters; other random reads stay random. */
function scriptCodes(...codes: string[]) {
  const real = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array;
    const next = codes[0]?.replace(/^dc/, "");
    if (!next || bytes.length !== next.length) return real(bytes) as unknown as T;
    codes.shift();
    bytes.set(Array.from(next, (c) => "bcdfghjkmnpqrstvwxyz".indexOf(c)));
    return array;
  });
}

function setup() {
  const env = { DISCORD_BOT_TOKEN: "secret", DISCORD_PUBLIC_KEY: "00".repeat(32) } as Env;
  env.MAP_ROOMS = createRoomNamespace(env);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "900000000000000001" })));
  const preset = resolvePreset("pd3")!;
  const room = (name: string) => env.MAP_ROOMS.get(name as never);
  const command = async (name: string, cmd: Record<string, unknown>) =>
    (await room(name).fetch("https://room.internal/command", { method: "POST", body: JSON.stringify(cmd) })).json();
  const state = async (name: string) =>
    ((await (await room(name).fetch("https://room.internal/state")).json()) as { state: RoomState }).state;
  const map = {
    mapSlug: preset.slug, mapName: preset.name, shortName: preset.shortName, ch: 1, world: "Windia",
    spots: preset.spots, creator: { id: "42", name: "Lead", ign: "Alpha", avatar: null }
  };
  const openBoard = async (channelId: string) => {
    await command(`g1:${channelId}`, {
      type: "open", interactionId: `open-${channelId}`, roomId: `r-${channelId}`, guildId: "g1", channelId,
      canAttachFiles: false, ...map
    });
    return state(`g1:${channelId}`);
  };
  const api = async (path: string, body?: unknown) => {
    const res = await worker.fetch(
      new Request(`https://queue.maplelounge.app/api/web/rooms${path}`, {
        method: body ? "POST" : "GET",
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const createWeb = () => api("", { mapSlug: "pd3", ch: 1, world: "Windia", creator: { ign: "Alpha" } });
  return { env, command, state, map, openBoard, api, createWeb };
}

describe("room codes", () => {
  it("generates 6 unambiguous consonants, with dc reserved for Discord", () => {
    for (let i = 0; i < 500; i++) {
      const web = generateWebRoomCode();
      expect(web).toMatch(/^[bcdfghjkmnpqrstvwxyz]{6}$/);
      expect(web.startsWith("dc")).toBe(false);
      expect(generateDiscordRoomCode()).toMatch(/^dc[bcdfghjkmnpqrstvwxyz]{4}$/);
    }
    // The first draw spells "dcbbbb", so it has to be thrown away
    let draws = 0;
    vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).set(draws++ === 0 ? [2, 1, 0, 0, 0, 0] : [7, 8, 10, 12, 17, 11]);
      return array;
    });
    expect(generateWebRoomCode()).toBe("kmprxq");
  });

  it("picks another web code when the first belongs to an active room", async () => {
    const { createWeb } = setup();
    scriptCodes("kmprxq", "kmprxq", "nnnnnn");
    const first = await createWeb();
    const second = await createWeb();
    expect([first.body.code, second.body.code]).toEqual(["kmprxq", "nnnnnn"]);
    expect(second.status).toBe(201);
    expect(second.body.state.webCode).toBe("nnnnnn");
  });

  it("gives up cleanly when every web code is taken", async () => {
    const { createWeb } = setup();
    scriptCodes(...Array(6).fill("kmprxq"));
    expect((await createWeb()).status).toBe(201);
    const res = await createWeb();
    expect(res.status).toBe(500);
    expect(res.body).not.toHaveProperty("leaderToken");
  });

  it("picks another Discord code when another channel holds the first", async () => {
    const { env, openBoard } = setup();
    scriptCodes("dckmpr", "dckmpr", "dcnnnn");
    expect((await openBoard("c1")).webCode).toBe("dckmpr");
    const second = await openBoard("c2");
    expect(second).toMatchObject({ status: "active", webCode: "dcnnnn" });
    expect((await lookupDirectoryEntry(env, "dckmpr"))?.doName).toBe("g1:c1");
    expect((await lookupDirectoryEntry(env, "dcnnnn"))?.doName).toBe("g1:c2");
  });

  it.each(["throws", "answers 500"])("falls back to a long Discord code when the directory %s", async (mode) => {
    const { env, openBoard } = setup();
    const get = env.MAP_ROOMS.get.bind(env.MAP_ROOMS);
    env.MAP_ROOMS.get = ((name: string) => {
      if (name !== "global:web_directory") return get(name as never);
      if (mode === "throws") throw new Error("down");
      return { fetch: async () => new Response("busy", { status: 500 }) };
    }) as never;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const board = await openBoard("c1");
    expect(board.status).toBe("active");
    expect(board.webCode).toMatch(/^dc[bcdfghjkmnpqrstvwxyz]{8}$/);
    expect(log).toHaveBeenCalled();
  });

  it("keeps a board's code its own after more than 7 days of use", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const hour = 3_600_000;
    const { env, command, state, openBoard } = setup();
    scriptCodes("dckmpr", "dckmpr", "dcnnnn");
    await openBoard("c1");

    vi.setSystemTime(t0 + 20 * hour);
    await command("g1:c1", {
      type: "join", interactionId: "j1", roomId: "r-c1", actor: { id: "7", name: "Bee", ign: "Bravo", avatar: null }
    });
    vi.setSystemTime(t0 + 168 * hour);
    await (env.MAP_ROOMS.get("g1:c1" as never) as unknown as { alarm: () => Promise<void> }).alarm();

    vi.setSystemTime(t0 + 170 * hour);
    expect((await state("g1:c1")).status).toBe("active");
    expect((await lookupDirectoryEntry(env, "dckmpr"))?.expiresAt).toBe(t0 + 188 * hour);
    const second = await openBoard("c2");
    expect(second.webCode).toBe("dcnnnn");
    await upsertDirectoryEntry(env, second, "dckmpr", "g1:c2", false);
    expect((await lookupDirectoryEntry(env, "dckmpr"))?.doName).toBe("g1:c1");
  });

  it("lists only known boards through seven days and their one-day recovery window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const day = 86_400_000;
    const { api, createWeb, openBoard } = setup();
    const web = (await createWeb()).body.code;
    const discord = (await openBoard("c1")).webCode!;
    const list = async () => (await api(`?codes=${web},${discord},missing&includeClosed=1`)).body.rooms;
    vi.setSystemTime(start + 7 * day - 1);
    expect(await list()).toMatchObject([
      { code: web, status: "active", expiresAt: start + 7 * day },
      { code: discord, status: "active", expiresAt: start + 7 * day }
    ]);
    vi.setSystemTime(start + 7 * day);
    const closed = await list();
    expect(closed).toMatchObject([
      { code: web, status: "closed", expiresAt: start + 8 * day },
      { code: discord, status: "closed", expiresAt: start + 8 * day }
    ]);
    for (const entry of closed) {
      for (const key of ["roomId", "doName", "leaderId", "spots", "queue"]) expect(entry).not.toHaveProperty(key);
    }
    vi.setSystemTime(start + 8 * day - 1);
    expect(await list()).toHaveLength(2);
    expect((await api(`?codes=${web},${discord}`)).body.rooms).toEqual([]);
    vi.setSystemTime(start + 8 * day);
    expect(await list()).toEqual([]);
  });

  it("never substitutes a replacement board or reports a directory failure as an empty lobby", async () => {
    const { env, api, openBoard } = setup();
    const board = await openBoard("c1");
    await upsertDirectoryEntry(env, board, "dcolder", "g1:c1", false);
    const path = "?codes=dcolder&includeClosed=1";
    expect((await api(path)).body.rooms).toEqual([]);
    env.MAP_ROOMS.get = (() => ({ fetch: async () => new Response("busy", { status: 500 }) })) as never;
    expect((await api(path)).status).toBe(503);
  });

  it("does not reuse a closed web room's code", async () => {
    const { command, state, createWeb } = setup();
    scriptCodes("kmprxq", "kmprxq", "nnnnnn");
    await createWeb();
    const room = await state("web:kmprxq");
    await command("web:kmprxq", {
      type: "close", interactionId: "x", roomId: room.roomId, actorId: room.leaderId,
      actor: { id: room.leaderId, name: "Alpha", avatar: null }, isMod: true
    });
    expect((await state("web:kmprxq")).status).toBe("closed");
    expect((await createWeb()).body.code).toBe("nnnnnn");
  });

  it("still accepts 6-10 character codes holding vowels and digits", async () => {
    const { command, map, api } = setup();
    for (const code of ["aeioux", "dc5xe3pf37"]) {
      expect(extractWebRoomCode(code.toUpperCase())).toBe(code);
      expect(extractWebRoomCode(`https://maplelounge.app/queue/${code}`)).toBe(code);
    }
    await command("web:aeioux", { type: "open_web", interactionId: "o", roomId: "w_aeioux", webCode: "aeioux", ...map });
    expect((await api("/aeioux")).status).toBe(200);
  });

  it("still parses, loads and joins legacy 8-10 character codes", async () => {
    const { env, command, state, map, api } = setup();
    expect(extractWebRoomCode("https://maplelounge.app/#queue/ab12cd34")).toBe("ab12cd34");
    expect(extractWebRoomCode("dc12345678")).toBe("dc12345678");

    await command("web:ab12cd34", { type: "open_web", interactionId: "o", roomId: "w_ab12cd34", webCode: "ab12cd34", ...map });
    await command("g1:c1", {
      type: "open", interactionId: "o", roomId: "r1", guildId: "g1", channelId: "c1", canAttachFiles: false, ...map
    });
    // A board opened before this change keeps its 10-character code
    await upsertDirectoryEntry(env, await state("g1:c1"), "dc12345678", "g1:c1", false);
    const board = await state("g1:c1");
    const get = env.MAP_ROOMS.get.bind(env.MAP_ROOMS);
    env.MAP_ROOMS.get = ((name: string) => {
      const stub = get(name as never);
      if (name !== "g1:c1") return stub;
      return {
        fetch: async (url: string, init?: RequestInit) => {
          const res = await stub.fetch(url, init);
          if (!url.includes("/state")) return res;
          return Response.json({ state: { ...board, webCode: "dc12345678" } });
        }
      };
    }) as never;

    expect((await api("/ab12cd34")).status).toBe(200);
    expect((await api("/dc12345678")).status).toBe(200);
    const joined = await api("/ab12cd34/action", { action: "join", actor: { id: "web_p2", ign: "Bravo" } });
    expect(joined.status).toBe(200);
    expect(joined.body.state.queue.length + joined.body.state.spots.filter((s: any) => s.occupant).length).toBeGreaterThan(0);
  });
});
