import { DiscordApiError, type DiscordClient } from "../discord-api.ts";
import { emojiName, mapMonsters, type MonsterIds } from "../platform-monsters.ts";
import { renderMonsterPng } from "../renderer.ts";
import type { Env } from "../types.ts";

type EmojiClient = Pick<DiscordClient, "listApplicationEmojis" | "createApplicationEmoji">;
const HOUR = 3_600_000;
const RETRY = 60_000;

// One named object owns registration for every guild. Serialize cold starts and
// always re-list after an ambiguous POST failure before attempting another upload.
export class MonsterCatalog {
  private emojis = new Map<string, string>();
  private refreshAt = 0;
  private retryAt = 0;
  private running?: Promise<void>;

  async resolve(slug: string, appId: string, discord: EmojiClient): Promise<MonsterIds> {
    const keys = mapMonsters(slug);
    if (!keys.length) return {};
    while (this.running) await this.running;
    const now = Date.now();
    if (now >= this.retryAt && (now >= this.refreshAt || keys.some(key => !this.emojis.has(emojiName(key))))) {
      this.running = (async () => {
        try {
          if (now >= this.refreshAt) {
            const list = await discord.listApplicationEmojis(appId);
            this.emojis = new Map(list.map(item => [item.name, item.id]));
            this.refreshAt = now + HOUR;
          }
          for (const key of keys) {
            const name = emojiName(key);
            if (this.emojis.has(name)) continue;
            const png = await renderMonsterPng(key);
            const image = "data:image/png;base64," + btoa(String.fromCharCode(...png));
            const created = await discord.createApplicationEmoji(appId, name, image);
            this.emojis.set(name, created.id);
          }
        } catch (err) {
          const api = err instanceof DiscordApiError ? err : null;
          this.retryAt = Date.now() + Math.max(RETRY, api?.retryAfterMs ?? 0);
          this.refreshAt = 0;
          console.warn("Monster emojis unavailable", api?.status ?? "render or network error");
        }
      })().finally(() => { this.running = undefined; });
      await this.running;
    }
    const ids: MonsterIds = {};
    for (const key of keys) {
      const id = this.emojis.get(emojiName(key));
      if (id) ids[key] = id;
    }
    return ids;
  }
}

// Avoid calling the catalog on every clock edit. A slow or unavailable catalog
// must never prevent a board from opening, updating or accepting offers.
export class RoomEmojiCache {
  private cached?: { slug: string; ids: MonsterIds; until: number };

  async get(env: Env, slug: string): Promise<MonsterIds | undefined> {
    const keys = mapMonsters(slug);
    if (!keys.length || !env.MAP_ROOMS || !/^\d{17,20}$/.test(env.DISCORD_APPLICATION_ID)) return;
    if (this.cached?.slug === slug && this.cached.until > Date.now()) return this.cached.ids;
    let ids: MonsterIds = {};
    try {
      const rooms = env.MAP_ROOMS;
      const catalog = rooms.get(rooms.idFromName("global:monster-emojis"));
      const response = await catalog.fetch("https://room.internal/monster-emojis?map=" + slug, {
        signal: AbortSignal.timeout(2500)
      });
      if (response.ok) ids = await response.json<MonsterIds>();
    } catch {
      // Fall through to the normal text board.
    }
    const ttl = keys.every(key => ids[key]) ? HOUR : RETRY;
    this.cached = { slug, ids, until: Date.now() + ttl };
    return ids;
  }
}
