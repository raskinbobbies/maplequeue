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

export const MAX_BATCH_NAMES = 40;
const BATCH_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_BATCH_CACHE = 500;
const GUILD_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_GUILD_CACHE = 100;
const MISS_CACHE_TTL_MS = 60 * 1000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const batchCache = new Map<string, CacheEntry<ClassicRankBatchCharacter | null>>();
const guildCache = new Map<string, CacheEntry<ClassicRankGuild | null>>();

// Upstream 429 cooldown: while active, nothing is sent to ClassicRank
let rateLimitedUntil = 0;

function isCoolingDown(): boolean {
  return Date.now() < rateLimitedUntil;
}

function retryAfterSeconds(res: Response): number {
  const header = res.headers.get("Retry-After")?.trim() ?? "";
  const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.ceil(Math.min(120, Math.max(5, seconds))) : 30;
}

function startCooldown(res: Response): void {
  const clamped = retryAfterSeconds(res);
  rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + clamped * 1000);
}

function readCache<T>(cache: Map<string, CacheEntry<T>>, key: string): CacheEntry<T> | undefined {
  const entry = cache.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry;
}

function writeCache<T>(
  cache: Map<string, CacheEntry<T>>,
  max: number,
  key: string,
  value: T,
  ttlMs: number
): void {
  if (!cache.has(key) && cache.size >= max) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function clearClassicRankCache(): void {
  lookupCache.clear();
  batchCache.clear();
  guildCache.clear();
  rateLimitedUntil = 0;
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

const CLASSICRANK_EMBLEM_URL_RE =
  /^https:\/\/classicrank\.com\/assets\/guildmarks\/[A-Za-z0-9._/@-]+\.png$/;

export function isAllowedClassicRankEmblemUrl(url?: unknown): url is string {
  // ".." would let an otherwise allowed path escape /assets/guildmarks/
  if (typeof url !== "string" || !CLASSICRANK_EMBLEM_URL_RE.test(url)) return false;
  const path = url.slice("https://classicrank.com".length);
  return !path.includes("..") && !path.includes("/./") && !path.includes("//");
}

const CLASSICRANK_GUILD_URL_RE = /^https:\/\/classicrank\.com\/guild\/(windia|zenith)\/([^/?#\\\s]+)$/;

function isAllowedClassicRankGuildUrl(url: string | null): url is string {
  const segment = url ? CLASSICRANK_GUILD_URL_RE.exec(url)?.[2] : undefined;
  return segment !== undefined && !/\.\.|%2e%2e|^(\.|%2e)$/i.test(segment);
}

export type ClassicRankGuildInfo = { name: string; id: number | null; emblem: string | null };

export interface ClassicRankBatchCharacter {
  ign: string;
  world: World;
  level: number | null;
  job: string | null;
  photoUrl: string | null;
  verified: boolean;
  guild: ClassicRankGuildInfo | null;
}

export type ClassicRankBatchResult =
  | { ok: true; characters: ClassicRankBatchCharacter[] }
  // characters holds whatever was already cached when the upstream request failed
  | { ok: false; reason: "rate_limited" | "unavailable"; characters: ClassicRankBatchCharacter[] };

export interface ClassicRankGuildMember {
  ign: string;
  level: number | null;
  job: string | null;
  role: string | null;
  guildMaster: boolean;
  probablyLeft: boolean;
}

export interface ClassicRankGuild {
  id: number | null;
  name: string;
  world: World;
  emblem: string | null;
  members: number | null;
  url: string | null;
  roster: ClassicRankGuildMember[];
}

export type ClassicRankGuildResult =
  | { ok: true; guild: ClassicRankGuild }
  | { ok: false; reason: "invalid_name" | "not_found" | "rate_limited" | "unavailable" | "no_api_key" };

function toNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseGuildInfo(raw: unknown): ClassicRankGuildInfo | null {
  const guild = raw as { name?: unknown; id?: unknown; emblem?: unknown } | null | undefined;
  const name = toText(guild?.name);
  if (!name) return null;
  return {
    name,
    id: toNumber(guild!.id),
    emblem: isAllowedClassicRankEmblemUrl(guild!.emblem) ? guild!.emblem : null
  };
}

function apiHeaders(apiKey?: string): Record<string, string> {
  return {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
    ...(apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {})
  };
}

export interface ClassicRankCharacter {
  guild?: ClassicRankGuildInfo | null;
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
    guild?: unknown;
  };
}

export async function resolveStaticPhotoUrl(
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
    if (res.status === 429) startCooldown(res);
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
  fetchImpl: typeof fetch = fetch,
  apiKey?: string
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
  if (isCoolingDown()) return { ok: false, reason: "rate_limited" };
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
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    });

    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return cacheAndReturn({ ok: false, reason: "not_found" });
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      startCooldown(res);
      // Respect ClassicRank rate limits — never bypass 429 by hitting another endpoint
      return { ok: false, reason: "rate_limited" };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: "unavailable" };
    }

    const parsed = (await res.json()) as ClassicRankApiResponse;
    const data = parsed?.data;
    if (!data || typeof data.name !== "string" || data.name.trim().toLowerCase() !== ign.toLowerCase()) {
      return cacheAndReturn({ ok: false, reason: "not_found" });
    }

    const rawPhoto = typeof data.photo === "string" ? data.photo.trim() : "";
    const photoUrl = rawPhoto ? await resolveStaticPhotoUrl(rawPhoto, fetchImpl) : null;
    if (!photoUrl) {
      // A 429 on the avatar redirect says nothing about whether a portrait exists
      if (isCoolingDown()) return { ok: false, reason: "rate_limited" };
      return cacheAndReturn({ ok: false, reason: "no_photo" });
    }

    return cacheAndReturn({
      ok: true,
      character: {
        ign: data.name.trim(),
        world: data.world === "zenith" ? "Zenith" : "Windia",
        level: typeof data.level === "number" && Number.isFinite(data.level) ? data.level : null,
        job: typeof data.job === "string" && data.job.trim() ? data.job.trim() : null,
        photoUrl,
        ...(data.guild !== undefined ? { guild: parseGuildInfo(data.guild) } : {})
      }
    });
  } catch (err) {
    console.warn("ClassicRank lookup failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "unavailable" };
  }
}

export async function lookupClassicRankCharactersBatch(
  rawIgns: string[],
  world: World,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
  options: { fresh?: boolean } = {}
): Promise<ClassicRankBatchResult> {
  const unique = new Map<string, string>();
  for (const raw of rawIgns) {
    const ign = raw.trim();
    if (!IGN_RE.test(ign)) continue;
    unique.set(ign.toLowerCase(), unique.get(ign.toLowerCase()) ?? ign);
    if (unique.size >= MAX_BATCH_NAMES) break;
  }

  const worldSlug = world === "Zenith" ? "zenith" : "windia";
  const characters: ClassicRankBatchCharacter[] = [];
  const missing = new Map<string, string>();
  for (const [lower, ign] of unique) {
    const cached = options.fresh ? undefined : readCache(batchCache, `${worldSlug}:${lower}`);
    if (!cached) missing.set(lower, ign);
    else if (cached.value) characters.push(cached.value);
  }
  if (missing.size === 0) return { ok: true, characters };

  if (isCoolingDown()) return { ok: false, reason: "rate_limited", characters };

  // Guild fields need a partner key; asking without one gets the whole request refused
  const fields = `name,level,job,photo,verified${apiKey?.trim() ? ",guild" : ""}`;
  const url =
    `${CLASSICRANK_API_BASE}/characters?world=${worldSlug}` +
    `&names=${[...missing.values()].join(",")}&fields=${fields}`;

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 429) startCooldown(res);
      return { ok: false, reason: res.status === 429 ? "rate_limited" : "unavailable", characters };
    }
    const data = ((await res.json()) as { data?: unknown })?.data;
    if (!Array.isArray(data)) return { ok: false, reason: "unavailable", characters };

    for (const item of data as Array<Record<string, unknown> | null>) {
      const ign = toText(item?.name);
      if (!item || !ign || !missing.delete(ign.toLowerCase())) continue;
      const photo = toText(item.photo);
      const character: ClassicRankBatchCharacter = {
        ign,
        world,
        level: toNumber(item.level),
        job: toText(item.job),
        // No redirect resolution here: it would cost one extra request per character
        photoUrl:
          photo && (CLASSICRANK_PHOTO_URL_RE.test(photo) || CLASSICRANK_AVATAR_URL_RE.test(photo))
            ? photo
            : null,
        verified: item.verified === true,
        guild: parseGuildInfo(item.guild)
      };
      characters.push(character);
      writeCache(batchCache, MAX_BATCH_CACHE, `${worldSlug}:${ign.toLowerCase()}`, character, BATCH_CACHE_TTL_MS);
    }
    for (const lower of missing.keys()) {
      writeCache(batchCache, MAX_BATCH_CACHE, `${worldSlug}:${lower}`, null, MISS_CACHE_TTL_MS);
    }
    return { ok: true, characters };
  } catch (err) {
    console.warn("ClassicRank batch lookup failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "unavailable", characters };
  }
}

export async function lookupClassicRankGuild(
  rawGuildName: string,
  world: World,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankGuildResult> {
  const name = rawGuildName.trim();
  // "." and ".." survive encodeURIComponent and would be resolved as path segments
  if (!name || name.length > 32 || name === "." || name === ".." || /[\/\p{Cc}\p{Cs}]/u.test(name)) {
    return { ok: false, reason: "invalid_name" };
  }
  if (!apiKey?.trim()) return { ok: false, reason: "no_api_key" };

  const worldSlug = world === "Zenith" ? "zenith" : "windia";
  const cacheKey = `${worldSlug}:${name.toLowerCase()}`;
  const cached = readCache(guildCache, cacheKey);
  if (cached) {
    return cached.value ? { ok: true, guild: cached.value } : { ok: false, reason: "not_found" };
  }
  if (isCoolingDown()) return { ok: false, reason: "rate_limited" };
  const notFound = (): ClassicRankGuildResult => {
    writeCache(guildCache, MAX_GUILD_CACHE, cacheKey, null, MISS_CACHE_TTL_MS);
    return { ok: false, reason: "not_found" };
  };

  try {
    const res = await fetchImpl(`${CLASSICRANK_API_BASE}/guilds/${worldSlug}/${encodeURIComponent(name)}`, {
      method: "GET",
      redirect: "manual",
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 404) return notFound();
      if (res.status === 429) startCooldown(res);
      return { ok: false, reason: res.status === 429 ? "rate_limited" : "unavailable" };
    }
    const data = ((await res.json()) as { data?: Record<string, unknown> })?.data;
    const guildName = toText(data?.name);
    if (!data || !guildName) return notFound();

    const emblem = (data.emblem as { image?: unknown } | null | undefined)?.image;
    const pageUrl = toText(data.url);
    const roster: ClassicRankGuildMember[] = [];
    for (const item of Array.isArray(data.roster) ? (data.roster as Array<Record<string, unknown> | null>) : []) {
      const ign = toText(item?.name);
      if (!item || !ign) continue;
      roster.push({
        ign,
        level: toNumber(item.level),
        job: toText(item.job),
        role: toText(item.role),
        guildMaster: item.guild_master === true,
        probablyLeft: item.probably_left === true
      });
    }
    const guild: ClassicRankGuild = {
      id: toNumber(data.id),
      name: guildName,
      world,
      emblem: isAllowedClassicRankEmblemUrl(emblem) ? emblem : null,
      members: toNumber(data.members),
      url: isAllowedClassicRankGuildUrl(pageUrl) ? pageUrl : null,
      roster
    };
    writeCache(guildCache, MAX_GUILD_CACHE, cacheKey, guild, GUILD_CACHE_TTL_MS);
    return { ok: true, guild };
  } catch (err) {
    console.warn("ClassicRank guild lookup failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "unavailable" };
  }
}

const VERIFY_TIMEOUT_MS = 6000;
export const VERIFY_CODE_RE = /^[A-Z0-9]{2,12}-[A-Z0-9]{4,16}$/i;

export interface ClassicRankVerification {
  status: "pending" | "verified" | "expired";
  code: string | null;
  name: string | null;
  world: string | null;
  ref: string | null;
  via: string | null;
  scanner: string | null;
  steps: string[];
  /** Epoch milliseconds */
  expiresAt: number;
  expiresIn: number;
  heard: { message?: unknown; [key: string]: unknown } | null;
  note: string | null;
  message: string | null;
}

export type ClassicRankVerifyResult =
  | { ok: true; data: ClassicRankVerification }
  | ClassicRankVerifyFailure;

export interface ClassicRankVerifyFailure {
  ok: false;
  reason: "no_scanner" | "not_found" | "rate_limited" | "unavailable";
  retryAfter?: number;
}

export interface ClassicRankDiscordCharacter {
  name: string;
  world: World;
}

const DEFAULT_VERIFY_EXPIRY_SEC = 900;

// ClassicRank sends ISO-8601; accept epoch seconds or milliseconds too
function toExpiresAt(raw: unknown, expiresIn: number | null): number {
  const numeric =
    typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : null;
  const ms =
    numeric !== null ? (numeric < 1e12 ? numeric * 1000 : numeric) : typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : Date.now() + (expiresIn ?? DEFAULT_VERIFY_EXPIRY_SEC) * 1000;
}

// Verification responses are per-player and live: never cached, never shared between requests
async function verifyRequest(
  path: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch,
  body?: Record<string, unknown>,
  method: "GET" | "POST" = body ? "POST" : "GET"
): Promise<ClassicRankVerifyResult> {
  if (!apiKey?.trim()) return { ok: false, reason: "unavailable" };
  try {
    const res = await fetchImpl(`${CLASSICRANK_API_BASE}/verify${path}`, {
      method,
      redirect: "manual",
      headers: { ...apiHeaders(apiKey), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    });
    const parsed = (await res.json().catch(() => null)) as {
      code?: unknown;
      message?: unknown;
      error?: unknown;
      data?: Record<string, unknown>;
    } | null;
    if (!res.ok) {
      const error = parsed?.error as { code?: unknown } | string | null | undefined;
      const errorCode = parsed?.code ?? (typeof error === "string" ? error : error?.code);
      if (res.status === 503 && errorCode === "no_scanner") return { ok: false, reason: "no_scanner" };
      if (res.status === 404) return { ok: false, reason: "not_found" };
      // Verification does not start the lookup cooldown: the two are limited separately
      if (res.status === 429) return { ok: false, reason: "rate_limited", retryAfter: retryAfterSeconds(res) };
      return { ok: false, reason: "unavailable" };
    }
    const data = parsed?.data;
    const status = data?.status;
    if (!data || (status !== "pending" && status !== "verified" && status !== "expired")) {
      return { ok: false, reason: "unavailable" };
    }
    const code = toText(data.code);
    const scanner = toText(data.scanner);
    const expiresIn = toNumber(data.expires_in);
    const expiresAt = toExpiresAt(data.expires_at, expiresIn);
    return {
      ok: true,
      data: {
        status,
        code: code && VERIFY_CODE_RE.test(code) ? code : null,
        name: toText(data.name),
        world: toText(data.world)?.toLowerCase() ?? null,
        ref: toText(data.ref),
        via: toText(data.via),
        // Shown to players as a whisper target, so it must look like a character name
        scanner: scanner && IGN_RE.test(scanner) ? scanner : null,
        steps: Array.isArray(data.steps) ? data.steps.filter((s): s is string => typeof s === "string") : [],
        expiresAt,
        expiresIn: expiresIn ?? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)),
        heard: data.heard && typeof data.heard === "object" ? (data.heard as ClassicRankVerification["heard"]) : null,
        note: toText(data.note),
        message: toText(data.message) ?? toText(parsed?.message)
      }
    };
  } catch (err) {
    console.warn("ClassicRank verify failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, reason: "unavailable" };
  }
}

/** A pending check is only usable if the player can be told what to whisper and to whom. */
function requireWhisperTarget(result: ClassicRankVerifyResult): ClassicRankVerifyResult {
  if (result.ok && result.data.status === "pending" && (!result.data.code || !result.data.scanner)) {
    return { ok: false, reason: "unavailable" };
  }
  return result;
}

export async function startClassicRankVerify(
  params: { world: World; name: string; ref: string; discordId?: string },
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankVerifyResult> {
  const world = params.world === "Zenith" ? "zenith" : "windia";
  const result = await verifyRequest("", apiKey, fetchImpl, {
    world,
    name: params.name,
    ref: params.ref,
    ...(params.discordId ? { discord_id: params.discordId } : {})
  });
  // Never accept an instant pass for a different character than the one asked about
  if (
    result.ok &&
    ((result.data.name && result.data.name.toLowerCase() !== params.name.toLowerCase()) ||
      (result.data.world && result.data.world !== world))
  ) {
    return { ok: false, reason: "unavailable" };
  }
  return requireWhisperTarget(result);
}

export async function pollClassicRankVerify(
  code: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankVerifyResult> {
  if (!VERIFY_CODE_RE.test(code)) return { ok: false, reason: "not_found" };
  return verifyRequest(`/${encodeURIComponent(code)}`, apiKey, fetchImpl);
}

export async function swapClassicRankVerify(
  code: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankVerifyResult> {
  if (!VERIFY_CODE_RE.test(code)) return { ok: false, reason: "not_found" };
  const result = await verifyRequest(`/${encodeURIComponent(code)}/swap`, apiKey, fetchImpl, undefined, "POST");
  // ClassicRank may rotate the code; otherwise the current one still applies
  if (result.ok && result.data.status === "pending") result.data.code ??= code;
  return requireWhisperTarget(result);
}

/** Characters this Discord account verified on ClassicRank; empty on any failure. */
export async function lookupClassicRankDiscordVerified(
  discordId: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch
): Promise<ClassicRankDiscordCharacter[]> {
  if (!apiKey?.trim() || !/^[A-Za-z0-9_-]+$/.test(discordId)) return [];
  try {
    const res = await fetchImpl(`${CLASSICRANK_API_BASE}/verify/discord/${encodeURIComponent(discordId)}`, {
      method: "GET",
      redirect: "manual",
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const data = ((await res.json()) as { data?: unknown })?.data;
    if (!Array.isArray(data)) return [];
    const characters: ClassicRankDiscordCharacter[] = [];
    for (const item of data as Array<Record<string, unknown> | null>) {
      const name = toText(item?.name);
      const world = toText(item?.world)?.toLowerCase();
      if (name && (world === "windia" || world === "zenith")) {
        characters.push({ name, world: world === "zenith" ? "Zenith" : "Windia" });
      }
    }
    return characters;
  } catch (err) {
    console.warn("ClassicRank Discord lookup failed:", err instanceof Error ? err.message : String(err));
    return [];
  }
}
