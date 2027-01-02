import { describe, expect, it, vi } from "vitest";
import { createDiscordClient, DiscordApiError } from "../src/discord-api.ts";
import { MonsterCatalog, RoomEmojiCache } from "../src/do/monster-emojis.ts";
import { buildBoardPayload, countComponents, type DiscordComponent } from "../src/format.ts";
import { monsterSvg } from "../src/monster-art.ts";
import { mapMonsters, platformMonsters } from "../src/platform-monsters.ts";
import { MAP_PRESETS } from "../src/presets.ts";
import { renderMonsterPng } from "../src/renderer.ts";
import { createRoom } from "../src/state.ts";
import type { Env } from "../src/types.ts";

const app = "123456789012345678";
const ids = { echopus: "123456789012345679", duskmander: "123456789012345680" };
const user = { id: "web_abc", name: "Frutie", avatar: null };
function roomFor(slug: string) {
  const map = MAP_PRESETS.find(p => p.slug === slug)!;
  return createRoom({
    roomId: "r1", guildId: "g1", channelId: "c1", mapSlug: slug, mapName: map.name,
    shortName: map.shortName, ch: 34, world: "Windia", spots: map.spots, creator: user, now: 1
  });
}

describe("Discord monster icons", () => {
  it("covers each preset, follows moved pins, and leaves unknown maps undecorated", async () => {
    for (const p of MAP_PRESETS) {
      for (const spot of p.spots) expect(platformMonsters(p.slug, spot).length).toBeGreaterThan(0);
    }
    expect(platformMonsters("pd3", { x: .3, y: .9 })).toEqual(["duskmander", "echopus"]);
    expect(platformMonsters("pd3", { x: .7, y: .9 })).toEqual(["duskmander"]);
    expect(platformMonsters("custom", { x: .3, y: .9 })).toEqual([]);
    const keys = new Set(MAP_PRESETS.flatMap(p => mapMonsters(p.slug)));
    expect(keys.size).toBe(14);
    for (const key of keys) {
      expect(monsterSvg(key)).not.toContain("undefined");
      expect(monsterSvg(key)).toContain("<path");
      const png = await renderMonsterPng(key);
      expect([...png.slice(0, 4)]).toEqual([137, 80, 78, 71]);
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      expect([view.getUint32(16), view.getUint32(20)]).toEqual([128, 128]);
      expect(png[25]).toBe(6); // PNG color type RGBA, preserving the transparent background
      expect(png.length).toBeLessThan(256 * 1024);
    }
  });

  it("reuses current art and upgrades a pixel icon only once across concurrent opens", async () => {
    const requests: Request[] = [];
    const discord = createDiscordClient("test", async (url, init) => {
      const req = new Request(url, init);
      requests.push(req);
      return Response.json(req.method === "GET"
        ? { items: [
            { id: ids.echopus, name: "mq_v2_echopus" },
            { id: "123456789012345681", name: "mq_duskmander" }
          ] }
        : { id: ids.duskmander, name: "mq_v2_duskmander" });
    });
    const catalog = new MonsterCatalog();
    expect(await Promise.all([catalog.resolve("pd3", app, discord), catalog.resolve("pd3", app, discord)])).toEqual([ids, ids]);
    expect(requests.map(r => r.method)).toEqual(["GET", "POST"]);
    for (const req of requests) {
      expect(req.url).toBe(`https://discord.com/api/v10/applications/${app}/emojis`);
      expect(req.headers.get("authorization")).toBe("Bot test");
    }
    expect(await requests[1]!.json()).toEqual({ name: "mq_v2_duskmander", image: expect.stringMatching(/^data:image\/png;base64,iVBOR/) });
  });

  it("keeps known icons on a rate limit and rechecks before retrying uploads", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const list = vi.fn().mockResolvedValueOnce([{ name: "mq_v2_echopus", id: ids.echopus }])
        .mockResolvedValue(Object.entries(ids).map(([key, id]) => ({ name: "mq_v2_" + key, id })));
      const create = vi.fn().mockRejectedValue(new DiscordApiError(429, "", 90_000));
      const client = { listApplicationEmojis: list, createApplicationEmoji: create };
      const catalog = new MonsterCatalog();
      expect(await catalog.resolve("pd3", app, client)).toEqual({ echopus: ids.echopus });
      vi.advanceTimersByTime(61_000);
      await catalog.resolve("pd3", app, client);
      expect(list).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000);
      expect(await catalog.resolve("pd3", app, client)).toEqual(ids);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("caches lookups for clock edits and degrades to text on errors", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(ids)).mockRejectedValue(new Error("offline"));
    const env = { DISCORD_APPLICATION_ID: app, MAP_ROOMS: { idFromName: String, get: () => ({ fetch }) } } as unknown as Env;
    const cache = new RoomEmojiCache();
    expect(await cache.get(env, "custom")).toBeUndefined();
    expect(await cache.get(env, "pd3")).toEqual(ids);
    expect(await cache.get(env, "pd3")).toEqual(ids);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await cache.get(env, "dv2")).toEqual({});
  });

  it("separates every platform and keeps offers, waiters and clocks with the correct row", () => {
    const room = roomFor("pd3");
    room.spots[0]!.occupant = { ...user, id: "web_other", name: "Other" };
    room.spots[0]!.seatedAt = 1;
    room.queue = [{ user, joinedAt: 1, preferredSpots: [0] }];
    room.spots[2]!.pendingOffer = { user: { ...user, id: "web_offer" }, offeredAt: 1, expiresAt: null };
    const parts = buildBoardPayload(room, { monsterIds: ids }, 120001).components[0]!.components as DiscordComponent[];
    expect(parts.map(p => p.type)).toEqual([10, 14, 9, 14, 10, 14, 9, 14, 10, 14, 10, 14, 10, 1]);
    const first = JSON.stringify(parts[2]);
    expect(first).toContain(`<:mq_v2_echopus:${ids.echopus}> Top`);
    for (const bit of ["2m seated", "2m waiting", "Offer to Frutie"]) expect(first).toContain(bit);
    expect(JSON.stringify(parts[6])).toContain("Claim Spot");
    expect(parts[8]!.content).toContain(`<:mq_v2_duskmander:${ids.duskmander}><:mq_v2_echopus:${ids.echopus}> Bot-Left`);
    expect(JSON.stringify(buildBoardPayload(room))).not.toContain("mq_v2_echopus");
  });

  it("preserves seven dividers and all eight actions with a minimap at the component limit", () => {
    const room = roomFor("sleepy4");
    room.spots = Array.from({ length: 8 }, (_, index) => ({ ...room.spots[0]!, index }));
    room.queue = [{ user, joinedAt: 1 }];
    const monsterIds = Object.fromEntries(mapMonsters("sleepy4").map(key => [key, ids.echopus]));
    const { components } = buildBoardPayload(room, { monsterIds, attachmentFilename: "map.png" });
    const inner = components[0]!.components as DiscordComponent[];
    expect(inner.filter(p => p.type === 14)).toHaveLength(7);
    expect(inner.filter(p => p.type === 9)).toHaveLength(8);
    expect(countComponents(components)).toBeLessThanOrEqual(40);
    expect(JSON.stringify(inner).match(/<:mq_v2_/g)).toHaveLength(32);
  });
});
