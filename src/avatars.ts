import type { RoomState, UserRef } from "./types.ts";
import { MAX_VISUAL_SPOT_WAITERS } from "./types.ts";
import { selectVisibleWaiters } from "./state.ts";
import { validateAvatarHash } from "./discord-security.ts";
import { isAllowedClassicRankPhotoUrl } from "./classicrank.ts";

const USER_ID_RE = /^\d{15,22}$/;
const AVATAR_TIMEOUT_MS = 1500;
const MAX_AVATAR_BYTES = 128 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 45 * 1000;
const MAX_CACHE_ENTRIES = 128;
const MAX_CONCURRENT_FETCHES = 5;
// Shared per render: stays under the Workers Free 50-subrequest limit with room for Discord calls
const MAX_FETCH_ATTEMPTS = 36;
const FETCH_DEADLINE_MS = 4000;
const USER_AGENT = "MapleLounge (+https://maplelounge.app)";

interface CacheEntry {
  dataUri: string | null;
  expiresAt: number;
}

const avatarCache = new Map<string, CacheEntry>();

export function clearAvatarCache(): void {
  avatarCache.clear();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const PNG_IEND_CHUNK = new Uint8Array([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
]);

function hasCompletePngEndChunk(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  const start = bytes.length - PNG_IEND_CHUNK.length;
  for (let i = 0; i < PNG_IEND_CHUNK.length; i++) {
    if (bytes[start + i] !== PNG_IEND_CHUNK[i]) return false;
  }
  return true;
}

function detectImageMime(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    hasCompletePngEndChunk(bytes)
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  ) {
    return "image/jpeg";
  }
  return null;
}

function buildAvatarUrl(user: UserRef): string | null {
  if (!USER_ID_RE.test(user.id)) return null;
  const hash = validateAvatarHash(user.avatar);
  if (!hash) return null;
  // Always request 128px PNG (even for Nitro a_* animated hashes) — crisp on 1280x720 cards
  return `https://cdn.discordapp.com/avatars/${user.id}/${hash}.png?size=128`;
}

async function readCappedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const lenHeader = res.headers.get("Content-Length");
  if (lenHeader && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

function getCached(key: string, now: number): { hit: boolean; dataUri: string | null } {
  const entry = avatarCache.get(key);
  if (!entry) return { hit: false, dataUri: null };
  if (now >= entry.expiresAt) {
    avatarCache.delete(key);
    return { hit: false, dataUri: null };
  }
  // Refresh LRU order
  avatarCache.delete(key);
  avatarCache.set(key, entry);
  return { hit: true, dataUri: entry.dataUri };
}

function setCached(key: string, dataUri: string | null, now: number): void {
  if (avatarCache.has(key)) avatarCache.delete(key);
  const ttl = dataUri ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
  avatarCache.set(key, { dataUri, expiresAt: now + ttl });
  while (avatarCache.size > MAX_CACHE_ENTRIES) {
    const oldest = avatarCache.keys().next().value;
    if (oldest !== undefined) avatarCache.delete(oldest);
    else break;
  }
}

interface FetchPass {
  attemptsLeft: number;
  deadline: number;
  classicRankLimited: boolean;
}

async function fetchImageDataUri(
  url: string,
  cacheKey: string,
  fetchImpl: typeof fetch,
  now: number,
  pass: FetchPass,
  isClassicRank = false
): Promise<string | null> {
  const cached = getCached(cacheKey, now);
  if (cached.hit) return cached.dataUri;

  const remaining = pass.deadline - Date.now();
  if (pass.attemptsLeft <= 0 || remaining <= 0 || (isClassicRank && pass.classicRankLimited)) {
    return null;
  }
  pass.attemptsLeft--;

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(Math.min(AVATAR_TIMEOUT_MS, remaining))
    });
    if (isClassicRank && res.status === 429) pass.classicRankLimited = true;
    if ((res.status >= 300 && res.status < 400) || !res.ok) {
      await res.body?.cancel().catch(() => {});
      setCached(cacheKey, null, now);
      return null;
    }
    const bytes = await readCappedBytes(res, MAX_AVATAR_BYTES);
    if (!bytes) {
      setCached(cacheKey, null, now);
      return null;
    }
    const mime = detectImageMime(bytes);
    if (!mime) {
      setCached(cacheKey, null, now);
      return null;
    }
    const dataUri = `data:${mime};base64,${bytesToBase64(bytes)}`;
    setCached(cacheKey, dataUri, now);
    return dataUri;
  } catch (err) {
    console.warn("Avatar fetch failed:", err instanceof Error ? err.message : String(err));
    // A request cut short by the pass deadline says nothing about the image itself
    if (remaining >= AVATAR_TIMEOUT_MS) setCached(cacheKey, null, now);
    return null;
  }
}

async function fetchSingleAvatar(
  user: UserRef,
  fetchImpl: typeof fetch,
  now: number,
  pass: FetchPass
): Promise<string | null> {
  // Prefer linked MapleStory Classic World character portrait from ClassicRank
  if (isAllowedClassicRankPhotoUrl(user.maplePhotoUrl)) {
    const mapleUri = await fetchImageDataUri(
      user.maplePhotoUrl,
      `maple:${user.maplePhotoUrl}`,
      fetchImpl,
      now,
      pass,
      true
    );
    if (mapleUri) return mapleUri;
  }

  // Fallback to Discord avatar
  const discordUrl = buildAvatarUrl(user);
  if (!discordUrl) return null;
  return fetchImageDataUri(discordUrl, `${user.id}:${user.avatar}`, fetchImpl, now, pass);
}

export async function fetchRoomAvatars(
  state: RoomState,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<Map<string, string>> {
  const { dock, spotWaiters } = selectVisibleWaiters(state);
  // Highest priority first: whatever the budget cuts off is the least prominent on the card
  const tiers: UserRef[][] = [
    state.spots.flatMap((spot) => {
      const user = spot.occupant ?? spot.pendingOffer?.user;
      return user ? [user] : [];
    }),
    dock.map((w) => w.entry.user),
    spotWaiters.flatMap((list) => list.slice(0, MAX_VISUAL_SPOT_WAITERS).map((w) => w.entry.user))
  ];
  const pass: FetchPass = {
    attemptsLeft: MAX_FETCH_ATTEMPTS,
    deadline: Date.now() + FETCH_DEADLINE_MS,
    classicRankLimited: false
  };
  const seen = new Set<string>();
  const out = new Map<string, string>();

  for (const tier of tiers) {
    const users = tier.filter((u) => !seen.has(u.id) && Boolean(seen.add(u.id)));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < users.length) {
        const u = users[cursor++]!;
        const uri = await fetchSingleAvatar(u, fetchImpl, now, pass);
        if (uri) out.set(u.id, uri);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_FETCHES, users.length) }, worker));
  }
  return out;
}
