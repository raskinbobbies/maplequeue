import { describe, expect, it, vi } from "vitest";
import { buildTacticalCardSvg, renderTacticalCardPng } from "../src/renderer.ts";
import { clearAvatarCache, fetchRoomAvatars } from "../src/avatars.ts";
import { createRoom, joinQueue, leaveRoom } from "../src/state.ts";
import { parseCustomPlatforms, resolvePreset } from "../src/presets.ts";
import type { RoomState, UserRef } from "../src/types.ts";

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

const u = (id: string, name: string, avatar: string | null = null): UserRef => ({
  id,
  name,
  avatar
});

describe("renderer and avatar fetcher", () => {
  it("renders valid 1280x860 PNGs for tall, wide, 8-spot, empty-party queue-leader, dynamic RS2 zone boxes, and non-ASCII labels", async () => {
    const rot2 = resolvePreset("rotting2")!;
    let tallRoom = createRoom({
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
    });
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
    expect(readPngSize(tallPng)).toEqual({ width: 1280, height: 860 });

    // Tall minimap renders circular player avatar directly on the map with pixelated ClassicRank portrait
    const mapleRoom = createRoom({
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
    });
    const mapleSvg = buildTacticalCardSvg(mapleRoom, avatars, {
      rotting2: { width: 85, height: 206, dataUri: TINY_PNG_URI }
    });
    expect(mapleSvg).toContain('id="tav-0"');
    expect(mapleSvg).toContain('image-rendering="pixelated"');
    expect(mapleSvg).toContain(TINY_PNG_URI);

    // Queue-only leader (all seats vacated) gets gold crown on waitlist #1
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
    expect(readPngSize(customPng)).toEqual({ width: 1280, height: 860 });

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
    const shiftedSvg = buildTacticalCardSvg(shiftedRs2, new Map(), {
      rotting2: { width: 85, height: 206, dataUri: TINY_PNG_URI }
    });
    // Midpoint between y=0.1 and y=0.7 is 0.4, so top box is 40% height and bottom box is 60% height (not equal 50/50)
    const bandHeights = Array.from(
      shiftedSvg.matchAll(/fill-opacity="0\.14"[^>]*|height="([0-9.]+)" rx="4" fill="[^"]+" fill-opacity="0\.14"/g)
    )
      .map((m) => (m[1] ? Number(m[1]) : null))
      .filter((n): n is number => n !== null);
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
    let room = createRoom({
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
    });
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
    const truncRoom = createRoom({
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
    });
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

    const classicRoom = createRoom({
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
    });
    const preferMaple = await fetchRoomAvatars(classicRoom, classicFetch, 1000);
    expect(preferMaple.get("100000000000000001")).toMatch(/^data:image\/png;base64,/);

    clearAvatarCache();
    failClassic = true;
    const fallbackDiscord = await fetchRoomAvatars(classicRoom, classicFetch, 2000);
    expect(fallbackDiscord.get("100000000000000001")).toMatch(/^data:image\/jpeg;base64,/);
  });
});
