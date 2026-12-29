import { describe, expect, it, vi } from "vitest";
import { Resvg } from "@resvg/resvg-wasm";
import { buildTacticalCardSvg, renderTacticalCardPng } from "../src/renderer.ts";
import { clearAvatarCache, fetchRoomAvatars } from "../src/avatars.ts";
import { createRoom, joinQueue, leaveRoom, passLeader, seatOrMoveUser } from "../src/state.ts";
import { parseCustomPlatforms, resolvePreset } from "../src/presets.ts";
import type { RoomState, UserRef } from "../src/types.ts";
import { MAP_SCHEMATICS, renderSchematicSvg } from "../src/schematics.ts";

const TINY_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
  ),
  (c) => c.charCodeAt(0)
);
const TINY_PNG_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

function readPngSize(png: Uint8Array): { width: number; height: number } {
  const sig = Array.from(png.subarray(0, 8));
  expect(sig).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

function mustOk<T extends { ok: boolean; state?: RoomState }>(res: T): RoomState {
  expect(res.ok).toBe(true);
  if (!res.ok || !res.state) throw new Error("Expected ok");
  return res.state;
}

function seatCreator(room: RoomState, now = room.createdAt): RoomState {
  if (!room.leader) throw new Error("Expected creator leader");
  const queued = mustOk(joinQueue(room, room.leader, now));
  return mustOk(seatOrMoveUser(queued, room.leader.id, 0, room.leader.id, false, now));
}

const u = (id: string, name: string, avatar: string | null = null): UserRef => ({
  id,
  name,
  avatar
});

describe("renderer and avatar fetcher", () => {
  it("renders valid 2x PNGs for tall, wide, 8-spot, empty-party queue-leader, dynamic RS2 zone boxes, and non-ASCII labels", async () => {
    const rot2 = resolvePreset("rotting2")!;
    let tallRoom = seatCreator(
      createRoom({
        roomId: "r-tall",
        guildId: "g1",
        channelId: "c1",
        mapSlug: rot2.slug,
        mapName: rot2.name,
        shortName: rot2.shortName,
        ch: 7,
        world: "Windia",
        spots: rot2.spots,
        creator: u("100000000000000001", "BabyMilo"),
        now: 1000
      }),
      1000
    );
    for (let i = 2; i <= 11; i++) {
      tallRoom = mustOk(
        joinQueue(tallRoom, u(`1000000000000000${String(i).padStart(2, "0")}`, `P${i}`), 1000 + i)
      );
    }

    const avatars = new Map<string, string>([
      ["100000000000000001", TINY_PNG_URI],
      ["100000000000000005", TINY_PNG_URI]
    ]);
    const tallPng = await renderTacticalCardPng(tallRoom, avatars, {
      rotting2: { width: 85, height: 206, dataUri: TINY_PNG_URI }
    });
    expect(readPngSize(tallPng)).toEqual({ width: 960, height: 1040 });

    // Tall minimap renders circular player avatar directly on the map with pixelated ClassicRank portrait
    const mapleRoom = seatCreator(
      createRoom({
        roomId: "r-maple",
        guildId: "g1",
        channelId: "c1",
        mapSlug: rot2.slug,
        mapName: rot2.name,
        shortName: rot2.shortName,
        ch: 15,
        world: "Windia",
        spots: rot2.spots,
        creator: {
          id: "100000000000000001",
          name: "DiscordNick",
          avatar: null,
          ign: "Asianeu",
          maplePhotoUrl: "https://classicrank.com/photos/10171.png"
        },
        now: 1000
      }),
      1000
    );
    const mapleSvg = buildTacticalCardSvg(mapleRoom, avatars, {
      rotting2: { width: 85, height: 206, dataUri: TINY_PNG_URI }
    });
    expect(mapleSvg).toContain('id="tav-0"');
    expect(mapleSvg).toContain('image-rendering="pixelated"');
    expect(mapleSvg).toContain(TINY_PNG_URI);

    // Queue-only leader (all seats vacated) gets gold crown on waitlist #1
    tallRoom = mustOk(passLeader(tallRoom, "100000000000000002", "100000000000000001", false, 1900));
    tallRoom = mustOk(leaveRoom(tallRoom, "100000000000000001", 2000));
    expect(tallRoom.leaderId).toBe("100000000000000002");
    const qLeaderSvg = buildTacticalCardSvg(tallRoom, avatars, {});
    expect(qLeaderSvg).toContain("#ffd156");

    // 8 custom spots with non-ASCII labels + prototype key slug ("toString") must not crash or render "PLAYER"
    const customSpots = parseCustomPlatforms("上部, 中左, 中右, 下部, 5, 6, 7, 8");
    const customRoom = createRoom({
      roomId: "r-c",
      guildId: "g1",
      channelId: "c2",
      mapSlug: "toString",
      mapName: "Custom",
      shortName: "Custom",
      ch: 2,
      world: "Zenith",
      spots: customSpots,
      creator: u("100000000000000001", "日本語"),
      now: 1000
    });
    const customPng = await renderTacticalCardPng(customRoom, new Map(), {});
    expect(readPngSize(customPng)).toEqual({ width: 1080, height: 900 });

    // RS2 horizontal zone boxes dynamically track edited pin Y midpoints instead of hardcoded 25% bands
    const shiftedRs2 = createRoom({
      roomId: "r-rs2-shift",
      guildId: "g1",
      channelId: "c1",
      mapSlug: rot2.slug,
      mapName: rot2.name,
      shortName: rot2.shortName,
      ch: 15,
      world: "Windia",
      spots: [
        { label: "Top", x: 0.5, y: 0.1 },
        { label: "Bot", x: 0.5, y: 0.7 }
      ],
      creator: u("100000000000000001", "BabyMilo"),
      now: 1000
    });
    const shiftedSvg = buildTacticalCardSvg(shiftedRs2, new Map(), {});
    // Midpoint between y=0.1 and y=0.7 is 0.4, so top box is 40% height and bottom box is 60% height (not equal 50/50)
    const bandHeights = Array.from(
      shiftedSvg.matchAll(/data-part="band"[^>]*? height="([0-9.]+)"/g),
      (m) => Number(m[1])
    );
    expect(bandHeights).toHaveLength(2);
    expect(bandHeights[1]!).toBeGreaterThan(bandHeights[0]! * 1.35);

    // Unsafe data URIs (e.g. SVG) are never interpolated into SVG output
    const badAvatars = new Map<string, string>([
      ["100000000000000001", "data:image/svg+xml;base64,PHN2Zz4="]
    ]);
    const svg = buildTacticalCardSvg(customRoom, badAvatars, {});
    expect(svg).not.toContain("data:image/svg+xml");

    // Curated 6 Classic World presets resolve cleanly
    expect(resolvePreset("pd3")?.slug).toBe("pd3");
    expect(resolvePreset("rs2")?.slug).toBe("rotting2");
    expect(resolvePreset("sd3")?.slug).toBe("sleepy3");
    expect(resolvePreset("sd4")?.slug).toBe("sleepy4");
    expect(resolvePreset("dv2")?.slug).toBe("dv2");
    expect(resolvePreset("dilapidated tomb")?.slug).toBe("tomb");

    // Smart positional keywords & explicit @x,y coordinates work on presets
    const threeSpots = parseCustomPlatforms("Top, Mid, Bot", rot2);
    expect(threeSpots).toEqual([
      { label: "Top", x: 0.5, y: 0.18 },
      { label: "Mid", x: 0.5, y: 0.52 },
      { label: "Bot", x: 0.5, y: 0.88 }
    ]);
    const pd3Preset = resolvePreset("pd3")!;
    expect(pd3Preset.spots).toHaveLength(5);
    const customCoords = parseCustomPlatforms("Top, Bot-L@25/90, Bot-R@75:90", pd3Preset);
    expect(customCoords).toEqual([
      { label: "Top", x: 0.5, y: 0.18 },
      { label: "Bot-L", x: 0.25, y: 0.9 },
      { label: "Bot-R", x: 0.75, y: 0.9 }
    ]);
  });

  it("uses redirect:manual (rejects 302), accepts PNG/JPEG, rejects WebP/oversized, skips #6+, and caches hits", async () => {
    clearAvatarCache();
    const calls: Array<{ url: string; redirect?: string }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, redirect: init?.redirect });
      if (url.includes("a_0123456789abcdef0123456789abcdef")) {
        return new Response(TINY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url.includes("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")) {
        return new Response(TINY_JPEG, { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      if (url.includes("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")) {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/x.png" } });
      }
      if (url.includes("11111111111111111111111111111111")) {
        return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]), { status: 200 });
      }
      if (url.includes("22222222222222222222222222222222")) {
        return new Response(new Uint8Array(140 * 1024), { status: 200 });
      }
      return new Response(TINY_PNG, { status: 200 });
    }) as unknown as typeof fetch;

    const sd3 = resolvePreset("sleepy3")!;
    let room = seatCreator(
      createRoom({
        roomId: "r-av",
        guildId: "g1",
        channelId: "c1",
        mapSlug: sd3.slug,
        mapName: sd3.name,
        shortName: sd3.shortName,
        ch: 3,
        world: "Windia",
        spots: sd3.spots,
        creator: u("100000000000000001", "NitroPng", "a_0123456789abcdef0123456789abcdef"),
        now: 1000
      }),
      1000
    );
    room = mustOk(joinQueue(room, u("100000000000000002", "JpegUser", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), 1100));
    room = mustOk(joinQueue(room, u("100000000000000003", "RedirectUser", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), 1200));
    room = mustOk(joinQueue(room, u("100000000000000004", "WebpUser", "11111111111111111111111111111111"), 1300));
    room = mustOk(joinQueue(room, u("100000000000000005", "BigUser", "22222222222222222222222222222222"), 1400));
    // Add queue #3, #4, #5, and #6 (queue #6 must NOT be fetched!)
    for (let i = 6; i <= 9; i++) {
      room = mustOk(
        joinQueue(
          room,
          u(`10000000000000000${i}`, `Q${i}`, `${String(i).repeat(32)}`),
          1400 + i
        )
      );
    }

    const first = await fetchRoomAvatars(room, mockFetch, 5000);
    expect(first.has("100000000000000001")).toBe(true);
    expect(first.get("100000000000000002")).toMatch(/^data:image\/jpeg;base64,/);
    expect(first.has("100000000000000003")).toBe(false); // 302 rejected
    expect(first.has("100000000000000004")).toBe(false); // WebP rejected
    expect(first.has("100000000000000005")).toBe(false); // >64KB rejected
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(calls.some((c) => c.url.includes("100000000000000009"))).toBe(false); // #6 not fetched

    // Second call hits both positive cache (user 1) and 45s negative cache (user 3/4/5)
    calls.length = 0;
    const second = await fetchRoomAvatars(room, mockFetch, 6000);
    expect(second.get("100000000000000001")).toBe(first.get("100000000000000001"));
    expect(calls).toHaveLength(0);

    // After 45s negative TTL expires, failed users retry while positive user 1 remains cached
    const third = await fetchRoomAvatars(room, mockFetch, 52000);
    expect(third.get("100000000000000001")).toBe(first.get("100000000000000001"));
    expect(calls.some((c) => c.url.includes("100000000000000001"))).toBe(false);
    expect(calls.some((c) => c.url.includes("100000000000000003"))).toBe(true);

    // Truncated PNG (missing 4-byte IEND CRC) is rejected
    clearAvatarCache();
    const truncatedPng = TINY_PNG.subarray(0, TINY_PNG.length - 4);
    const truncFetch = vi.fn(async () => new Response(truncatedPng, { status: 200 })) as unknown as typeof fetch;
    const truncRoom = seatCreator(
      createRoom({
        roomId: "r-tr",
        guildId: "g1",
        channelId: "c1",
        mapSlug: sd3.slug,
        mapName: sd3.name,
        shortName: sd3.shortName,
        ch: 3,
        world: "Windia",
        spots: sd3.spots,
        creator: u("100000000000000001", "Trunc", "cccccccccccccccccccccccccccccccc"),
        now: 1000
      }),
      1000
    );
    expect((await fetchRoomAvatars(truncRoom, truncFetch, 1000)).size).toBe(0);

    // Prefers linked ClassicRank photo PNG and falls back to Discord avatar on error
    clearAvatarCache();
    let failClassic = false;
    const classicFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://classicrank.com/photos/10171.png")) {
        if (failClassic) return new Response("err", { status: 503 });
        return new Response(TINY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url.startsWith("https://cdn.discordapp.com/avatars/")) {
        return new Response(TINY_JPEG, { status: 200, headers: { "Content-Type": "image/jpeg" } });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const classicRoom = seatCreator(
      createRoom({
        roomId: "r-cr",
        guildId: "g1",
        channelId: "c1",
        mapSlug: sd3.slug,
        mapName: sd3.name,
        shortName: sd3.shortName,
        ch: 3,
        world: "Windia",
        spots: sd3.spots,
        creator: {
          id: "100000000000000001",
          name: "Jin",
          avatar: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          ign: "Asianeu",
          maplePhotoUrl: "https://classicrank.com/photos/10171.png"
        },
        now: 1000
      }),
      1000
    );
    const preferMaple = await fetchRoomAvatars(classicRoom, classicFetch, 1000);
    expect(preferMaple.get("100000000000000001")).toMatch(/^data:image\/png;base64,/);

    clearAvatarCache();
    failClassic = true;
    const fallbackDiscord = await fetchRoomAvatars(classicRoom, classicFetch, 2000);
    expect(fallbackDiscord.get("100000000000000001")).toMatch(/^data:image\/jpeg;base64,/);
  });
});

const PRESET_SLUGS = ["pd3", "rotting2", "sleepy3", "sleepy4", "dv2", "tomb"] as const;

/** A busy board: seated leader, verified seat, pending offer, open spot, spot waiters and Any waiters. */
function busyRoom(slug: string): RoomState {
  const preset = resolvePreset(slug);
  const spots = preset?.spots ?? parseCustomPlatforms("Top, Mid, Bot");
  const named = (n: number, ign: string): UserRef => ({ ...u(`2000000000000000${String(n).padStart(2, "0")}`, ign), ign });
  const room = createRoom({
    roomId: `r-${slug}`,
    guildId: "g1",
    channelId: "c1",
    mapSlug: slug,
    mapName: preset?.name ?? "Custom",
    shortName: preset?.shortName ?? "Custom",
    ch: 4,
    world: "Windia",
    spots,
    creator: named(1, "Miupha"),
    now: 1000
  });
  room.spots[0]!.occupant = named(1, "Miupha");
  room.spots[1]!.occupant = { ...named(2, "WWWWWWWWWWWW"), verified: true };
  room.spots[2]!.pendingOffer = { user: named(3, "BabyMilo"), offeredAt: 1000, expiresAt: 9000 };
  if (room.spots[3]) room.spots[3].occupant = null;
  room.queue = [
    { user: named(4, "SpotFan"), joinedAt: 1, preferredSpots: [0] },
    { user: named(5, "Asianeu"), joinedAt: 2 },
    { user: named(6, "Second"), joinedAt: 3, preferredSpots: [0] },
    { user: named(7, "Third"), joinedAt: 4, preferredSpots: [0] },
    { user: named(8, "Fourth"), joinedAt: 5, preferredSpots: [0, 2] },
    ...[9, 10, 11, 12, 13].map((n) => ({ user: named(n, `Any${n}`), joinedAt: n }))
  ];
  return room;
}

describe("full-width schematic card", () => {
  it.each([...PRESET_SLUGS, "my-custom-map"])("renders %s with architecture, on-map IGNs and the queue dock", async (slug) => {
    const room = busyRoom(slug);
    const svg = buildTacticalCardSvg(room, new Map(), {});
    for (const part of ["platform", "rope"]) {
      expect(svg).toContain(`data-part="${part}"`);
    }
    if (slug !== "my-custom-map") expect(svg).toContain('data-part="ladder"');

    const onMap = svg.slice(svg.indexOf('id="map-spots"'), svg.indexOf('id="queue-dock"'));
    expect(onMap).toContain('data-label="MIUPHA"');
    expect(onMap).toContain('data-label="WWWWWWWWWWWW"');
    expect(onMap).toContain('data-label="OFFERED: BABYMILO"');
    expect(onMap).toContain('data-verified="true"');
    expect(onMap).toContain('data-waiter-spot="0" data-rank="1"');
    expect(onMap).toContain('data-waiter-spot="0" data-rank="3"');
    expect(onMap).toContain('data-waiter-spot="0" data-overflow="2"');
    expect(onMap).toContain('data-waiter-spot="2" data-rank="5"');
    for (const spot of room.spots) expect(onMap).toContain(`data-spot="${spot.index}"`);

    const dock = svg.slice(svg.indexOf('id="queue-dock"'));
    expect(dock).toContain('data-label="#2 ASIANEU"');
    expect(dock).not.toContain("SPOTFAN");
    expect(dock).toContain('data-dock-overflow="1"');
    expect(dock).toContain(`data-occupancy="2 / ${room.spots.length}"`);

    // No label box leaves the card
    const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!.map(Number);
    for (const m of onMap.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
      const [x, y, w, h] = m.slice(1).map(Number) as [number, number, number, number];
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x + w).toBeLessThanOrEqual(width!);
      expect(y + h).toBeLessThanOrEqual(height!);
    }

    const png = await renderTacticalCardPng(room, new Map(), {});
    expect(png.length).toBeGreaterThan(5000);
    const isShaft = ["rotting2", "sleepy3", "sleepy4"].includes(slug);
    expect(readPngSize(png)).toEqual(isShaft ? { width: 960, height: 1040 } : { width: 1080, height: 900 });
  });

  const emptyRoom = (slug: string): RoomState => {
    const preset = resolvePreset(slug)!;
    return createRoom({
      roomId: `r-${slug}`,
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 1,
      world: "Windia",
      spots: preset.spots,
      creator: u("100000000000000001", "BabyMilo"),
      now: 1000
    });
  };

  it.each([
    ["rotting2", 960, 1040],
    ["sleepy3", 960, 1040],
    ["sleepy4", 960, 1040],
    ["pd3", 1080, 900],
    ["dv2", 1080, 900],
    ["tomb", 1080, 900]
  ])("renders %s at 2x its logical canvas (%ix%i)", async (slug, width, height) => {
    const png = await renderTacticalCardPng(emptyRoom(slug), new Map());
    expect(readPngSize(png)).toEqual({ width, height });
  });

  it.each(PRESET_SLUGS)("leaves %s exits visible behind open spot labels", slug => {
    const svg = buildTacticalCardSvg(emptyRoom(slug), new Map(), {});
    const exits = [...svg.matchAll(/data-part="portal"><ellipse cx="([\d.]+)" cy="([\d.]+)"/g)];
    expect(exits).toHaveLength(MAP_SCHEMATICS[slug]!.portals.length);
    for (const [, cx, cy] of exits) {
      for (const [, box] of svg.matchAll(/data-box="([^"]+)"/g)) {
        const [x, y, w, h] = box!.split(" ").map(Number) as [number, number, number, number];
        expect(x + w <= Number(cx) - 6 || x >= Number(cx) + 6 ||
          y + h <= Number(cy) - 10 || y >= Number(cy) + 10).toBe(true);
      }
    }
  });

  it("retries at 1x when the 2x render throws, and throws if 1x fails too", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const render = vi.spyOn(Resvg.prototype, "render");
    try {
      render.mockImplementationOnce(() => {
        throw new Error("out of memory");
      });
      const png = await renderTacticalCardPng(emptyRoom("rotting2"), new Map());
      expect(readPngSize(png)).toEqual({ width: 480, height: 520 });
      expect(warn).toHaveBeenCalledTimes(1);

      render.mockImplementation(() => {
        throw new Error("still out of memory");
      });
      await expect(renderTacticalCardPng(emptyRoom("rotting2"), new Map())).rejects.toThrow("still out of memory");
    } finally {
      render.mockRestore();
      warn.mockRestore();
    }
  });

  it("shows a single centered bottom spot on an empty Dangerous Valley II board", () => {
    const preset = resolvePreset("dv2")!;
    expect(preset.spots.map(spot => spot.label)).toEqual(["Top", "Mid", "Bot"]);
    expect(preset.spots[2]).toMatchObject({ x: 0.5, y: 0.89 });
    const room = createRoom({
      roomId: "r-empty",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 1,
      world: "Windia",
      spots: preset.spots,
      creator: u("200000000000000001", "Solo"),
      now: 1000
    });
    room.spots.forEach((s) => (s.occupant = null));
    room.queue = [];
    const svg = buildTacticalCardSvg(room, new Map(), {});
    expect(svg).toContain('data-label="TOP · OPEN"');
    expect(svg).toContain('data-label="BOT · OPEN"');
    expect(svg).toContain('data-label="NO WAITERS"');
  });
});

describe("pre-offer on an occupied spot", () => {
  it("keeps the occupant on the map and calls out who is next", () => {
    const room = busyRoom("my-custom-map");
    room.spots[0]!.pendingOffer = { user: { ...u("9", "Incoming"), ign: "Incoming" }, offeredAt: 1000, expiresAt: 9000 };
    const svg = buildTacticalCardSvg(room, new Map(), {});
    const onMap = svg.slice(svg.indexOf('id="map-spots"'), svg.indexOf('id="queue-dock"'));
    expect(onMap).toContain('data-label="MIUPHA" data-tag="NEXT: INCOMING"');
    expect(onMap).not.toContain("OFFERED: INCOMING");
    expect(onMap).toContain('stroke-dasharray="4 3"');
  });
});

describe("canonical schematic geometry", () => {
  // Mirrored in maplechat: change both together
  it.each([
    ["pd3", 4, 15, 2, 1, 2],
    ["rotting2", 3, 10, 5, 4, 1],
    ["sleepy3", 2, 6, 6, 1, 2],
    ["sleepy4", 4, 4, 3, 1, 2],
    ["dv2", 5, 12, 2, 1, 1],
    ["tomb", 4, 17, 3, 4, 2]
  ] as const)("%s keeps its wall/platform/rope/ladder/portal counts", (slug, walls, platforms, ropes, ladders, portals) => {
    const map = MAP_SCHEMATICS[slug]!;
    expect([map.walls, map.platforms, map.ropes, map.ladders, map.portals].map((list) => list.length)).toEqual([
      walls,
      platforms,
      ropes,
      ladders,
      portals
    ]);
  });

  it("marks only exits to other maps on each preset", () => {
    expect(MAP_SCHEMATICS.pd3!.portals).toEqual([[0.09, 0.213], [0.1, 0.915]]);
    expect(MAP_SCHEMATICS.rotting2!.portals).toEqual([[0.79, 0.945]]);
    expect(MAP_SCHEMATICS.sleepy3!.portals).toEqual([[0.32, 0.087], [0.76, 0.86]]);
    expect(MAP_SCHEMATICS.sleepy4!.portals).toEqual([[0.76, 0.11], [0.15, 0.82]]);
    expect(MAP_SCHEMATICS.dv2!.portals).toEqual([[0.86, 0.83]]);
    expect(MAP_SCHEMATICS.tomb!.portals).toEqual([[0.86, 0.55], [0.15, 0.91]]);
  });

  it("keeps zone tints inside the shaft and rejects non-hex tint colors", () => {
    const svg = renderSchematicSvg("rotting2", 0, 0, 100, 1000, [
      { x: 0.5, y: 0.1, color: '"/><script>' },
      { x: 0.5, y: 0.9, color: "#23a55a" }
    ]);
    expect(svg).not.toContain("<script>");
    const bands = Array.from(svg.matchAll(/data-part="band"[^>]*? y="([0-9.]+)"[^>]*? height="([0-9.]+)"/g));
    expect(bands).toHaveLength(2);
    expect(Number(bands[0]![1])).toBeGreaterThanOrEqual(30);
    expect(Number(bands[1]![1]) + Number(bands[1]![2])).toBeLessThanOrEqual(945);
  });
});

describe("dense board layout", () => {
  const dense = (): RoomState => {
    const named = (n: number): UserRef => ({
      id: `4000000000000000${String(n).padStart(2, "0")}`,
      name: `WWWWWWWWWW${String(n).padStart(2, "0")}`,
      ign: `WWWWWWWWWW${String(n).padStart(2, "0")}`,
      avatar: null,
      verified: true
    });
    const room = createRoom({
      roomId: "r-dense",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Custom",
      shortName: "Custom",
      ch: 1,
      world: "Windia",
      spots: Array.from({ length: 8 }, (_, i) => ({ label: `Spot ${i + 1}`, x: 0.08 + i * 0.12, y: 0.1 })),
      creator: named(1),
      now: 1000
    });
    room.spots.forEach((s, i) => (s.occupant = named(i + 1)));
    room.queue = Array.from({ length: 16 }, (_, i) => ({
      user: named(20 + i),
      joinedAt: i,
      preferredSpots: [Math.floor(i / 2)]
    }));
    room.leaderId = room.queue[0]!.user.id;
    return room;
  };

  it("never overlaps labels with each other or with avatars on 8 crowded spots", () => {
    const svg = buildTacticalCardSvg(dense(), new Map(), {});
    const labels = Array.from(svg.matchAll(/data-box="([^"]+)"/g), (m) => m[1]!.split(" ").map(Number));
    expect(labels).toHaveLength(8);
    const avatars = Array.from(svg.matchAll(/<clipPath id="tav-\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g), (m) => {
      const [cx, cy, r] = m.slice(1).map(Number) as [number, number, number];
      return [cx - r, cy - r, r * 2, r * 2];
    });
    expect(avatars).toHaveLength(8);
    const hit = (a: number[], b: number[]) =>
      a[0]! < b[0]! + b[2]! - 0.2 && b[0]! < a[0]! + a[2]! - 0.2 && a[1]! < b[1]! + b[3]! - 0.2 && b[1]! < a[1]! + a[3]! - 0.2;
    labels.forEach((label, i) => {
      for (const other of labels.slice(i + 1)) expect(hit(label, other)).toBe(false);
      for (const avatar of avatars) expect(hit(label, avatar)).toBe(false);
    });
    for (let i = 0; i < 8; i++) expect(svg).toContain(`data-avatar-badge="${i}"`);
  });

  it("crowns and verifies spot waiters, embeds each portrait once and names a waiter-only dock", () => {
    const room = dense();
    const leader = room.queue[0]!;
    leader.preferredSpots = [0, 1, 2];
    const svg = buildTacticalCardSvg(room, new Map([[leader.user.id, TINY_PNG_URI]]), {});
    const chip = svg.slice(svg.indexOf('data-waiter-spot="0" data-rank="1"'), svg.indexOf('data-waiter-spot="0" data-rank="2"'));
    expect(chip).toContain("#ffd156");
    expect(chip).toContain('data-verified="true"');
    expect(svg.split(TINY_PNG_URI)).toHaveLength(2);
    expect(svg.match(/<use href="#av_0"/g)!.length).toBeGreaterThan(1);
    expect(svg).toContain('data-label="SPOT WAITERS"');
  });
});

describe("avatar fetch budget", () => {
  /** 8 seated, 5 Any waiters and 16 targeted: 29 players, each with a portrait and a Discord avatar. */
  const fullRoom = (): RoomState => {
    const named = (n: number): UserRef => ({
      id: `5000000000000000${String(n).padStart(2, "0")}`,
      name: `P${n}`,
      avatar: String(n).padStart(32, "a"),
      maplePhotoUrl: `https://classicrank.com/photos/${n}.png`
    });
    const room = createRoom({
      roomId: "r-budget",
      guildId: "g1",
      channelId: "c1",
      mapSlug: "custom",
      mapName: "Custom",
      shortName: "Custom",
      ch: 1,
      world: "Windia",
      spots: Array.from({ length: 8 }, (_, i) => ({ label: `S${i}`, x: 0.1 + i * 0.1, y: 0.5 })),
      creator: named(1),
      now: 1000
    });
    room.spots.forEach((s, i) => (s.occupant = named(i + 1)));
    // Targeted waiters are first in line, so queue order alone would fetch them before the dock
    room.queue = [
      ...Array.from({ length: 16 }, (_, i) => ({ user: named(20 + i), joinedAt: i, preferredSpots: [Math.floor(i / 2)] })),
      ...Array.from({ length: 5 }, (_, i) => ({ user: named(9 + i), joinedAt: 100 + i }))
    ];
    return room;
  };

  it("caps a cold pass at 36 attempts, occupants first, then the dock, then spot waiters", async () => {
    clearAvatarCache();
    const urls: string[] = [];
    const fail = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    await fetchRoomAvatars(fullRoom(), fail, 1000);
    expect(urls).toHaveLength(36);
    const order = urls.map((u) => {
      const n = Number(/photos\/(\d+)/.exec(u)?.[1] ?? /avatars\/5000000000000000(\d\d)/.exec(u)![1]);
      return n <= 8 ? 0 : n < 20 ? 1 : 2;
    });
    expect(order).toEqual([...order].sort());
    expect(order.filter((t) => t === 0)).toHaveLength(16);
    expect(order.filter((t) => t === 1)).toHaveLength(10);
  });

  it("stops ClassicRank portraits after the first 429 and still uses Discord avatars", async () => {
    clearAvatarCache();
    const urls: string[] = [];
    const limited = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return url.includes("classicrank.com")
        ? new Response("slow down", { status: 429 })
        : new Response(TINY_PNG, { status: 200 });
    }) as unknown as typeof fetch;
    const out = await fetchRoomAvatars(fullRoom(), limited, 1000);
    // Only the requests already in flight alongside the first 429 reach ClassicRank
    expect(urls.filter((u) => u.includes("classicrank.com")).length).toBeLessThanOrEqual(5);
    expect(out.size).toBe(29);
  });

  it("gives up on the whole pass after 4 seconds", async () => {
    clearAvatarCache();
    vi.useFakeTimers();
    try {
      const slow = vi.fn(async () => {
        vi.setSystemTime(Date.now() + 1000);
        return new Response("nope", { status: 404 });
      }) as unknown as typeof fetch;
      await fetchRoomAvatars(fullRoom(), slow, 1000);
      expect(slow).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("crowded avatars on a narrow shaft", () => {
  it("nudges Rotting Shaft II avatars apart so avatars, badges and labels never overlap", () => {
    const preset = resolvePreset("rotting2")!;
    const spots = parseCustomPlatforms("Top 1, Top 2, Top 3, Top 4, Top 5, Top 6, Mid, Bot", preset);
    const named = (n: number): UserRef => ({ ...u(`60000000000000000${n}`, `WWWWWWWWWWW${n}`), verified: true });
    const room = createRoom({
      roomId: "r-narrow",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 1,
      world: "Windia",
      spots,
      creator: named(1),
      now: 1000
    });
    room.spots.forEach((s, i) => (s.occupant = named(i + 1)));
    const svg = buildTacticalCardSvg(room, new Map(), {});

    type Rect = [number, number, number, number];
    const square = (cx: number, cy: number, r: number): Rect => [cx - r, cy - r, r * 2, r * 2];
    const circles = (re: RegExp) =>
      Array.from(svg.matchAll(re), (m) => square(Number(m[1]), Number(m[2]), Number(m[3])));
    const avatars = circles(/<clipPath id="tav-\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g);
    const badges = circles(/<g data-avatar-badge="\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g);
    const labels = Array.from(svg.matchAll(/data-box="([^"]+)"/g), (m) => m[1]!.split(" ").map(Number) as Rect);
    expect([avatars.length, badges.length, labels.length]).toEqual([8, 8, 8]);

    const hit = (a: Rect, b: Rect) =>
      a[0] < b[0] + b[2] - 0.2 && b[0] < a[0] + a[2] - 0.2 && a[1] < b[1] + b[3] - 0.2 && b[1] < a[1] + a[3] - 0.2;
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        expect(hit(labels[i]!, avatars[j]!)).toBe(false);
        expect(hit(labels[i]!, badges[j]!)).toBe(false);
        if (i === j) continue;
        expect(hit(avatars[i]!, avatars[j]!)).toBe(false);
        expect(hit(badges[i]!, badges[j]!)).toBe(false);
        expect(hit(badges[i]!, avatars[j]!)).toBe(false);
        expect(hit(labels[i]!, labels[j]!)).toBe(false);
      }
    }
    const dots = circles(/<circle data-anchor-dot="\d+" cx="([\d.]+)" cy="([\d.]+)" r="(3)"/g);
    expect(dots.length).toBeGreaterThan(0);
    for (const dot of dots) {
      for (const box of [...avatars, ...badges, ...labels]) expect(hit(dot, box)).toBe(false);
    }
  });

  it("keeps zone bands when a pin is dragged off-center and ignores 5 and 7 digit hex tints", () => {
    const svg = renderSchematicSvg("rotting2", 0, 0, 100, 1000, [
      { x: 0.25, y: 0.2, color: "#12345" },
      { x: 0.5, y: 0.8, color: "#1234567" }
    ]);
    expect(svg.match(/data-part="band"/g)).toHaveLength(2);
    expect(svg).not.toContain("#12345");
  });
});

describe("tight mobile-first canvas", () => {
  type Rect = [number, number, number, number];
  const hit = (a: Rect, b: Rect) =>
    a[0] < b[0] + b[2] - 0.2 && b[0] < a[0] + a[2] - 0.2 && a[1] < b[1] + b[3] - 0.2 && b[1] < a[1] + a[3] - 0.2;
  const viewBox = (svg: string) => /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!.slice(1).map(Number) as [number, number];
  const circles = (svg: string, re: RegExp): Rect[] =>
    Array.from(svg.matchAll(re), (m) => {
      const [cx, cy, r] = m.slice(1).map(Number) as [number, number, number];
      return [cx - r, cy - r, r * 2, r * 2];
    });
  const rects = (svg: string, re: RegExp): Rect[] => Array.from(svg.matchAll(re), (m) => m[1]!.split(" ").map(Number) as Rect);
  const named = (n: number): UserRef => ({
    ...u("70000000000000" + String(1000 + n), "WWWWWWWWWW" + String(10 + n)),
    verified: true
  });

  /** Avatars, badges, anchor dots and labels of the map never cover each other or leave the card. */
  function expectClearMap(svg: string): void {
    const map = svg.slice(svg.indexOf('id="map-spots"'), svg.indexOf('id="queue-dock"'));
    const [width, height] = viewBox(svg);
    const avatars = circles(svg, /<clipPath id="tav-\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g);
    const badges = circles(map, /<g data-avatar-badge="\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g);
    const dots = circles(map, /<circle data-anchor-dot="\d+" cx="([\d.]+)" cy="([\d.]+)" r="(3)"/g);
    const labels = rects(map, /data-box="([^"]+)"/g);
    expect(avatars.length).toBeGreaterThan(0);
    expect(badges).toHaveLength(avatars.length);
    for (const group of [avatars, badges, labels]) {
      group.forEach((a, i) => group.slice(i + 1).forEach((b) => expect(hit(a, b)).toBe(false)));
    }
    // A badge sits on its own avatar and on no other
    badges.forEach((b, i) => avatars.forEach((a, j) => i !== j && expect(hit(b, a)).toBe(false)));
    for (const label of labels) for (const other of [...avatars, ...badges]) expect(hit(label, other)).toBe(false);
    for (const dot of dots) for (const box of [...avatars, ...badges, ...labels]) expect(hit(dot, box)).toBe(false);
    for (const [x, y, w, h] of [...avatars, ...badges, ...labels]) {
      expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
      expect(x + w).toBeLessThanOrEqual(width);
      expect(y + h).toBeLessThanOrEqual(height);
    }
  }

  it.each(PRESET_SLUGS)("keeps %s clear with long names, with and without a dock", (slug) => {
    const tall = resolvePreset(slug)!.aspect < 0.7; // rotting2, sleepy3 and sleepy4 are shafts
    const room = busyRoom(slug);
    room.spots.forEach((s, i) => {
      s.occupant = named(i);
      s.pendingOffer = null;
    });
    for (const queue of [room.queue, []]) {
      room.queue = queue;
      const svg = buildTacticalCardSvg(room, new Map(), {});
      expect(viewBox(svg)).toEqual(tall ? [480, 520] : [540, 450]);
      expect(svg).toContain(room.spots.length > 5 ? 'r="15.0"' : 'r="22.0"');
      // The stage takes the height an empty dock gives up
      const stageH = Number(/<clipPath id="stageClip"><rect x="7" y="7" width="\d+" height="(\d+)"/.exec(svg)![1]);
      expect(stageH).toBe((tall ? 520 : 450) - 22 - (queue.length ? 54 : 38));
      expectClearMap(svg);
    }
  });

  // The 8-spot custom layout on tomb is covered by the pending-offer fixtures below
  it("seats Dilapidated Tomb's 4 preset spots without overlaps", () => {
    const room = busyRoom("tomb");
    expect(room.spots.map((s) => s.label)).toEqual(["Top", "Mid", "Lower", "Bot"]);
    room.spots.forEach((s, i) => {
      s.occupant = named(i);
      s.pendingOffer = null;
    });
    const svg = buildTacticalCardSvg(room, new Map(), {});
    expect(rects(svg, /data-box="([^"]+)"/g)).toHaveLength(4);
    expectClearMap(svg);
  });

  it("keeps the crowded 8-spot Rotting Shaft II clear", () => {
    const preset = resolvePreset("rotting2")!;
    const room = busyRoom("rotting2");
    room.spots = parseCustomPlatforms("Top 1, Top 2, Top 3, Top 4, Top 5, Top 6, Mid, Bot", preset).map((p, index) => ({
      ...p,
      index,
      occupant: named(index),
      seatedAt: 1000,
      pendingOffer: null
    }));
    expectClearMap(buildTacticalCardSvg(room, new Map(), {}));
  });

  // Bit i of "offers" turns spot i's occupant into a pending offer; each fixture once overlapped
  it.each([
    ["pd3", 48],
    ["dv2", 64],
    ["tomb", 64],
    ["rotting2", 48]
  ] as const)("keeps 8-spot %s clear with pending offers and spot waiters", (slug, offers) => {
    const room = busyRoom(slug);
    room.spots = parseCustomPlatforms("Top 1, Top 2, Top 3, Top 4, Top 5, Top 6, Mid, Bot", resolvePreset(slug)!).map((p, index) => {
      const offered = Boolean((offers >> index) & 1);
      return {
        ...p,
        index,
        occupant: offered ? null : named(index),
        seatedAt: offered ? null : 1000,
        pendingOffer: offered ? { user: named(index), offeredAt: 1000, expiresAt: 9000 } : null
      };
    });
    room.queue = Array.from({ length: 24 }, (_, i) => ({ user: named(20 + i), joinedAt: i, preferredSpots: [i % 8] }));
    const svg = buildTacticalCardSvg(room, new Map(), {});
    expect(rects(svg, /data-box="([^"]+)"/g)).toHaveLength(8);
    expectClearMap(svg);
  });

  it("fits 5 dock waiters, a two-digit overflow and occupancy on the 480px canvas", () => {
    const room = busyRoom("rotting2");
    room.queue = Array.from({ length: 17 }, (_, i) => ({ user: named(20 + i), joinedAt: i }));
    room.leaderId = room.queue[0]!.user.id;
    const svg = buildTacticalCardSvg(room, new Map(), {});
    const dock = svg.slice(svg.indexOf('id="queue-dock"'));
    const slots = rects(dock, /data-slot="([^"]+)"/g);
    expect(slots).toHaveLength(5);
    const pill = (attr: string): Rect =>
      new RegExp(attr + '="[^"]*"><rect x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"')
        .exec(dock)!
        .slice(1)
        .map(Number) as Rect;
    const all = [...slots, pill("data-dock-overflow"), pill("data-occupancy")];
    all.forEach((a, i) => all.slice(i + 1).forEach((b) => expect(hit(a, b)).toBe(false)));
    expect(all.at(-1)![0] + all.at(-1)![2]).toBeLessThanOrEqual(473);

    // The leader's crown (path top 1.5, stroke 1) stays inside the dock
    const crownY = Number(/translate\([\d.]+ ([\d.]+)\) scale\(0\.75\)">\s*<path d="M1 10/.exec(dock)![1]);
    expect(crownY + (1.5 - 0.5) * 0.75).toBeGreaterThanOrEqual(slots[0]![1]);

    // Every full 12-character name stays inside its own slot
    const names = Array.from(dock.matchAll(/data-dock-name="[^"]*">(.*?)<\/g><\/g>/gs), (m) => m[1]!);
    expect(names).toHaveLength(5);
    names.forEach((glyphs, i) => {
      const [x, , w] = slots[i]!;
      const drawn = Array.from(glyphs.matchAll(/translate\(([\d.]+) [\d.]+\) scale\(([\d.]+)\)/g), (m) => [Number(m[1]), Number(m[2])]);
      expect(drawn).toHaveLength(12);
      expect(dock).toContain('data-dock-name="' + named(20 + i).name + '"');
      for (const [gx, scale] of drawn) {
        expect(scale!).toBeGreaterThanOrEqual(0.5);
        expect(gx!).toBeGreaterThanOrEqual(x);
        expect(gx! + 9.2 * scale!).toBeLessThanOrEqual(x + w);
      }
    });
  });
});

describe("spot waiter names", () => {
  type Rect = [number, number, number, number];
  const hit = (a: Rect, b: Rect) =>
    a[0] < b[0] + b[2] - 0.2 && b[0] < a[0] + a[2] - 0.2 && a[1] < b[1] + b[3] - 0.2 && b[1] < a[1] + a[3] - 0.2;
  const named = (n: number, ign = `WWWWWWWWWW${n}`): UserRef => ({ ...u(`80000000000000${1000 + n}`, ign), ign, verified: true });

  const roomWithWaiters = (slug: string, count: number): RoomState => {
    const preset = resolvePreset(slug)!;
    const room = busyRoom(slug);
    const spots =
      count === preset.spots.length
        ? preset.spots
        : parseCustomPlatforms(Array.from({ length: count }, (_, i) => `Top ${i + 1}`).join(", "), preset);
    room.spots = spots.map((p, index) => ({ ...p, index, occupant: named(10 + index), seatedAt: 1000, pendingOffer: null }));
    // Three waiters per spot: two chips and a "+1"
    room.queue = Array.from({ length: count * 3 }, (_, i) => ({ user: named(20 + i), joinedAt: i, preferredSpots: [i % count] }));
    return room;
  };

  it.each(PRESET_SLUGS.flatMap((slug) => [4, 5, 8].map((count) => [slug, count] as const)))(
    "keeps waiter chips and 12-character names clear on %s with %i spots",
    (slug, count) => {
      const svg = buildTacticalCardSvg(roomWithWaiters(slug, count), new Map(), {});
      const map = svg.slice(svg.indexOf('id="map-spots"'), svg.indexOf('id="queue-dock"'));
      const [sx, sy, sw, sh] = /<clipPath id="stageClip"><rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/
        .exec(svg)!
        .slice(1)
        .map(Number) as Rect;

      const names = Array.from(
        map.matchAll(/data-waiter-name="(\w{12})"><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g),
        (m) => m.slice(2).map(Number) as Rect
      );
      // Every chip is named; only the fullest 8-spot boards may fold one spot's chips into "+N"
      const chips = map.match(/data-rank="/g)!.length;
      expect(names).toHaveLength(chips);
      expect(chips).toBeGreaterThanOrEqual(count === 8 ? count * 2 - 1 : count * 2);
      const avatars = Array.from(svg.matchAll(/<clipPath id="swav-[\d-]+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g), (m) => {
        const [cx, cy, r] = m.slice(1).map(Number) as [number, number, number];
        return [cx - r, cy - r, r * 2, r * 2] as Rect;
      });
      const overflow = Array.from(
        map.matchAll(/data-overflow="\d+"><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g),
        (m) => m.slice(1).map(Number) as Rect
      );
      const tav = Array.from(svg.matchAll(/<clipPath id="tav-\d+"><circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g), (m) => {
        const [cx, cy, r] = m.slice(1).map(Number) as [number, number, number];
        return [cx - r, cy - r, r * 2, r * 2] as Rect;
      });
      const pills = Array.from(map.matchAll(/data-box="[^"]+">\s*<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g), (m) =>
        m.slice(1).map(Number) as Rect
      );
      expect(pills).toHaveLength(count);

      const parts = [...names, ...avatars, ...overflow];
      for (const [x, y, w, h] of parts) {
        expect(x).toBeGreaterThanOrEqual(sx);
        expect(y).toBeGreaterThanOrEqual(sy);
        expect(x + w).toBeLessThanOrEqual(sx + sw);
        expect(y + h).toBeLessThanOrEqual(sy + sh);
        for (const other of [...pills, ...tav]) expect(hit([x, y, w, h], other)).toBe(false);
      }
      for (const group of [names, avatars]) {
        group.forEach((a, i) => group.slice(i + 1).forEach((b) => expect(hit(a, b)).toBe(false)));
      }
      for (const o of overflow) for (const other of [...names, ...avatars]) expect(hit(o, other)).toBe(false);
    }
  );

  it("names each chip with the IGN, falls back for non-ASCII names and renders at 2x", async () => {
    const room = roomWithWaiters("rotting2", 4);
    room.queue = [
      { user: named(1, "SpotFan"), joinedAt: 1, preferredSpots: [0] },
      { user: named(2, "ไทย"), joinedAt: 2, preferredSpots: [0] }
    ];
    const svg = buildTacticalCardSvg(room, new Map(), {});
    expect(svg).toContain('data-waiter-name="SPOTFAN"');
    expect(svg).toContain('data-waiter-name="PLAYER"');
    expect(readPngSize(await renderTacticalCardPng(room, new Map(), {}))).toEqual({ width: 960, height: 1040 });
  });
});

describe("seated player waiting for another spot", () => {
  it("draws their avatar and waiter chip without duplicate SVG ids", () => {
    const preset = resolvePreset("pd3")!;
    const base = seatCreator(
      createRoom({
        roomId: "r-hop", guildId: "g1", channelId: "c1", mapSlug: preset.slug, mapName: preset.name,
        shortName: preset.shortName, ch: 1, world: "Windia", spots: preset.spots, creator: u("1", "Hopper"), now: 1
      }),
      1
    );
    const room = mustOk(joinQueue(base, u("1", "Hopper"), 2, [1]));
    const svg = buildTacticalCardSvg(room, new Map([["1", TINY_PNG_URI]]));
    expect(svg).toContain("tav-0");
    expect(svg).toContain("swav-1-1");
    const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
