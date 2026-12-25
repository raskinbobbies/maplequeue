import type { World } from "./types.ts";

const CLASSICRANK_API_BASE = "https://classicrank.com/api/v1";
const USER_AGENT = "MapleLounge (+https://maplelounge.app)";
const LOOKUP_TIMEOUT_MS = 4000;
const LOOKUP_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_LOOKUP_CACHE = 200;

interface LookupCacheEntry {
  result: ClassicRankLookupResult;
  expiresAt: number;
}

const lookupCache = new Map<string, LookupCacheEntry>();

export function clearClassicRankCache(): void {
  lookupCache.clear();
}

export const IGN_RE = /^[A-Za-z0-9]{2,13}$/;

// Strictly whitelist ClassicRank static photo PNGs so arbitrary URLs can never be stored or fetched
const CLASSICRANK_PHOTO_URL_RE =
  /^https:\/\/classicrank\.com\/photos\/\d+\.png(?:\?v=[A-Za-z0-9%._:+ -]{1,64})?$/;
const CLASSICRANK_AVATAR_URL_RE =
  /^https:\/\/classicrank\.com\/api\/avatar\/(windia|zenith)\/[A-Za-z0-9%_-]{2,40}(?:\?v=[A-Za-z0-9%._:+ -]{1,64})?$/;

export function isAllowedClassicRankPhotoUrl(url?: string | null): url is string {
  return typeof url === "string" && CLASSICRANK_PHOTO_URL_RE.test(url);
}

export interface ClassicRankCharacter {
  ign: string;
  world: World;
  level: number | null;
  job: string | null;
  photoUrl: string;
}

export type ClassicRankLookupResult =
  | { ok: true; character: ClassicRankCharacter }
  | { ok: false; reason: "invalid_ign" | "not_found" | "no_photo" | "rate_limited" | "unavailable" };

interface ClassicRankApiResponse {
  data?: {
    name?: unknown;
    world?: unknown;
    level?: unknown;
    job?: unknown;
    photo?: unknown;
  };
}

async function resolveStaticPhotoUrl(
  rawPhotoUrl: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  if (isAllowedClassicRankPhotoUrl(rawPhotoUrl)) return rawPhotoUrl;
  if (!CLASSICRANK_AVATAR_URL_RE.test(rawPhotoUrl)) return null;

  try {
    const res = await fetchImpl(rawPhotoUrl, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("Location");
      if (loc && isAllowedClassicRankPhotoUrl(loc)) return loc;
    }
    return null;
  } catch {
    return null;
  }
}

export async function lookupClassicRankCharacter(
  rawIgn: string,
  world: World,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankLookupResult> {
  const ign = rawIgn.trim();
  if (!IGN_RE.test(ign)) {
    return { ok: false, reason: "invalid_ign" };
  }

  const worldSlug = world === "Zenith" ? "zenith" : "windia";
  const cacheKey = `${worldSlug}:${ign.toLowerCase()}`;
  const now = Date.now();
  if (fetchImpl === fetch) {
    const cached = lookupCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
    if (cached) lookupCache.delete(cacheKey);
  }
  const url = `${CLASSICRANK_API_BASE}/characters/${encodeURIComponent(ign)}?world=${worldSlug}`;

  const cacheAndReturn = (result: ClassicRankLookupResult): ClassicRankLookupResult => {
    if (fetchImpl === fetch && (result.ok || result.reason === "not_found" || result.reason === "no_photo")) {
      if (lookupCache.size >= MAX_LOOKUP_CACHE) {
        const oldestKey = lookupCache.keys().next().value;
        if (oldestKey) lookupCache.delete(oldestKey);
      }
      lookupCache.set(cacheKey, {
        result,
        expiresAt: now + (result.ok ? LOOKUP_CACHE_TTL_MS : 60 * 1000)
      });
    }
    return result;
  };

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    });

    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return cacheAndReturn({ ok: false, reason: "not_found" });
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      // Respect ClassicRank rate limits — never bypass 429 by hitting another endpoint
      return { ok: false, reason: "rate_limited" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: "unavailable" };
    }

    const parsed = (await res.json()) as ClassicRankApiResponse;
    const data = parsed?.data;
    if (!data || typeof data.name !== "string" || !data.name.trim()) {
      return cacheAndReturn({ ok: false, reason: "not_found" });
    }

    const rawPhoto = typeof data.photo === "string" ? data.photo.trim() : "";
    const photoUrl = rawPhoto ? await resolveStaticPhotoUrl(rawPhoto, fetchImpl) : null;
    if (!photoUrl) {
      return cacheAndReturn({ ok: false, reason: "no_photo" });
    }

    return cacheAndReturn({
      ok: true,
      character: {
        ign: data.name.trim(),
        world: data.world === "zenith" ? "Zenith" : "Windia",
        level: typeof data.level === "number" && Number.isFinite(data.level) ? data.level : null,
        job: typeof data.job === "string" && data.job.trim() ? data.job.trim() : null,
        photoUrl
      }
    });
  } catch (err) {
    console.warn("ClassicRank lookup failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "unavailable" };
  }
}
