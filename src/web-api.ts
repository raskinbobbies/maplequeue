import { discordManager, isAccessOperation, managerAccess, managerActions, validManager } from "./managers.ts";
import type { Env, PresetSpot, RoomState, UserRef, World } from "./types.ts";
import { MAX_CHANNEL } from "./types.ts";
import { MAP_PRESETS, parseCustomPlatforms, resolvePreset } from "./presets.ts";
import { MAP_PNG_ASSETS } from "./map-assets.ts";
import {
  lookupClassicRankCharacter,
  lookupClassicRankCharactersBatch,
  lookupClassicRankGuild,
  IGN_RE,
  MAX_BATCH_NAMES,
  pollClassicRankVerify,
  startClassicRankVerify,
  swapClassicRankVerify,
  VERIFY_CODE_RE,
  type ClassicRankVerification,
  type ClassicRankVerifyFailure
} from "./classicrank.ts";
import { sanitizeLabel } from "./discord-security.ts";
import {
  buildDiscordWebRoomCode,
  COVER_COOLDOWN_PREFIX,
  COVER_OFFER_ACTIVE_ERROR,
  generateDiscordRoomCode,
  generateWebRoomCode,
  ROOM_CODE_ATTEMPTS,
  canManageRoom,
  isStaleDiscordCode,
  ETA_FORBIDDEN_ERROR,
  REOPEN_FORBIDDEN_ERROR,
  ETA_STALE_ERROR,
  formatLeavingIn,
  LEADER_CLAIM_CANCEL_FORBIDDEN_ERROR,
  LEADER_CLAIM_COOLDOWN_ERROR,
  LEADER_CLAIM_JOIN_ERROR,
  LEADER_CLAIM_NONE_ERROR,
  LEADER_CLAIM_OWN_PENDING_ERROR,
  LEADER_CLAIM_PENDING_ERROR,
  LEADER_CLAIM_SEATED_ERROR,
  opaqueRoomUserId,
  serializeRoomForWeb
} from "./state.ts";
import {
  isVerifiedOwner,
  signVerifiedIgnToken,
  VERIFIED_PASS_TTL_MS,
  verifyVerifiedIgnToken,
  verifyVerifyHandoffToken,
  type VerifiedIgnRecord
} from "./verify.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";
import {
  CHECK_TOKEN_TTL_MS,
  WEB_TOKEN_TTL_MS,
  claimVerifiedIgn,
  createIgnLookup,
  getDirectoryStub,
  isWebUserId,
  lookupVerifiedIgn,
  persistLateLeaderProof,
  prefetchPassOwnership,
  releaseAllVerifiedIgnsForOwner,
  releaseVerifiedIgn,
  resolveLeaderTarget,
  resolveLiveVerifiedIgn,
  resolveWebActionActor,
  resolveWebIgnOwnership,
  signVerifyCheckToken,
  signWebToken,
  verifyVerifyCheckToken,
  verifyWebToken,
  type LeaderTarget,
  type VerifyCheckTokenPayload,
  type WebRoomTokenPayload
} from "./web-auth.ts";
import { buildWebActionCommand, hasInvalidCoords, type WebActionBody } from "./web-actions.ts";

export {
  buildDiscordWebRoomCode,
  COVER_COOLDOWN_PREFIX,
  COVER_OFFER_ACTIVE_ERROR,
  generateDiscordRoomCode,
  generateWebRoomCode,
  WEB_TOKEN_TTL_MS,
  claimVerifiedIgn,
  getDirectoryStub,
  lookupVerifiedIgn,
  releaseAllVerifiedIgnsForOwner,
  releaseVerifiedIgn,
  resolveLeaderTarget,
  signVerifyCheckToken,
  signWebToken,
  verifyVerifyCheckToken,
  verifyWebToken,
  type LeaderTarget,
  type VerifyCheckTokenPayload,
  type WebRoomTokenPayload
};

export const WEB_APP_ORIGIN = "https://maplelounge.app";
// Only "web:" owners, case-sensitive: the DO's device cap matches on the lowercase prefix
const WEB_OWNER_ID_RE = /^web:[A-Za-z0-9_-]{4,52}$/;
const DISCORD_LINK_URL_MAX = 512;

const ALLOWED_ORIGINS = new Set([
  "https://maplelounge.app",
  "https://www.maplelounge.app",
  "https://maplechat.pages.dev",
  "https://queue.maplelounge.app"
]);

export function isAllowedWebOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?$/.test(origin);
}

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowOrigin = isAllowedWebOrigin(origin) ? origin! : WEB_APP_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Verified-Token, X-Manager-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

export interface DirectoryRoomEntry {
  code: string;
  doName: string;
  roomId: string;
  source: "discord" | "web";
  mapSlug: string;
  mapName: string;
  shortName: string;
  ch: number;
  world: World;
  activeCount: number;
  spotCount: number;
  queueCount: number;
  isPublic: boolean;
  status: "active" | "closed";
  updatedAt: number;
  expiresAt: number;
}

function newVerifyRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `mlchk_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function buildWebRoomUrl(code: string, token?: string, verifyPassToken?: string): string {
  // Put personal signed tokens directly in the URL fragment (#) so they never hit server logs
  const base = `${WEB_APP_ORIGIN}/#queue/${encodeURIComponent(code)}`;
  if (!token) return base;
  const url = `${base}?t=${encodeURIComponent(token)}`;
  if (!verifyPassToken) return url;
  const withPass = `${url}&vp=${encodeURIComponent(verifyPassToken)}`;
  // Discord rejects the whole message over this limit, so drop the pass rather than the button
  return withPass.length <= DISCORD_LINK_URL_MAX ? withPass : url;
}

/**
 * Sign a room token into a link button URL. Over Discord's limit, shed bytes in order:
 * compact encoding, then the portrait, then the handoff pass, then the token itself.
 */
export async function buildSignedWebRoomUrl(
  payload: WebRoomTokenPayload,
  secret: string,
  verifyPassToken?: string
): Promise<string> {
  const variants: Array<[WebRoomTokenPayload, boolean]> = [
    [payload, false],
    [payload, true],
    [{ ...payload, photo: null, level: null }, true]
  ];
  for (const pass of verifyPassToken ? [verifyPassToken, undefined] : [undefined]) {
    for (const [claims, compact] of variants) {
      const url = buildWebRoomUrl(payload.code, await signWebToken(claims, secret, compact), pass);
      if (url.length <= DISCORD_LINK_URL_MAX && (!pass || url.includes("&vp="))) return url;
    }
  }
  return buildWebRoomUrl(payload.code);
}

export function buildWebSyncPassUrl(handoffToken: string): string {
  return `${WEB_APP_ORIGIN}/#sync-pass=${encodeURIComponent(handoffToken)}`;
}

export function extractWebRoomCode(input: string): string | null {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;
  const fromUrl = trimmed.match(/(?:[#/?&]queue\/|\/queue\/)([a-z0-9_-]{4,24})/i);
  if (fromUrl?.[1]) return fromUrl[1].toLowerCase();
  const bare = trimmed.replace(/^#/, "");
  if (/^[a-z0-9_-]{4,24}$/i.test(bare)) return bare.toLowerCase();
  return null;
}

function roomListing(
  state: RoomState,
  code: string,
  doName: string,
  isPublic: boolean
): DirectoryRoomEntry {
  return {
    code,
    doName,
    roomId: state.roomId,
    source: state.source ?? "discord",
    mapSlug: state.mapSlug,
    mapName: state.mapName,
    shortName: state.shortName,
    ch: state.ch,
    world: state.world,
    activeCount: state.spots.filter((s) => s.occupant !== null).length,
    spotCount: state.spots.length,
    queueCount: state.queue.length,
    isPublic,
    status: state.status === "active" ? "active" : "closed",
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt
  };
}

export async function upsertDirectoryEntry(
  env: Env,
  state: RoomState,
  code: string,
  doName: string,
  isPublic: boolean
): Promise<void> {
  const entry = roomListing(state, code, doName, isPublic);
  try {
    await getDirectoryStub(env).fetch("https://room.internal/directory", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry)
    });
  } catch (err) {
    console.error("Directory upsert failed:", err);
  }
}

export async function lookupDirectoryEntry(
  env: Env,
  code: string,
  strict = false
): Promise<DirectoryRoomEntry | null> {
  if (!/^[a-z0-9_-]{4,24}$/i.test(code)) return null;
  try {
    const res = await getDirectoryStub(env).fetch(
      `https://room.internal/directory?code=${encodeURIComponent(code)}`
    );
    if (!res.ok) throw new Error("Directory unavailable");
    const data = (await res.json()) as { entry?: DirectoryRoomEntry | null };
    return data.entry ?? null;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

// A Discord command or a room alarm can close a board without updating the directory.
// Check the room itself before removing a saved link or offering recovery.
async function savedRoomListing(env: Env, code: string): Promise<DirectoryRoomEntry | null> {
  const discord = code.toLowerCase().startsWith("dc");
  const doName = discord ? (await lookupDirectoryEntry(env, code, true))?.doName : `web:${code}`;
  if (!doName) return null;
  const stub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));
  const res = await stub.fetch("https://room.internal/state");
  if (!res.ok) throw new Error("Room unavailable");
  const { state } = await res.json() as { state: RoomState | null };
  if (!state || state.status === "opening" || (discord && isStaleDiscordCode(state, code))) return null;
  if (state.status === "closed" && state.source !== "web" && !state.messageId) return null;
  return roomListing(state, code, doName, false);
}

export function sanitizeRoomForWeb(state: RoomState): RoomState {
  return serializeRoomForWeb(state);
}

export function sanitizeWebReply(reply: string, ...states: RoomState[]): string {
  // Browsers cannot render Discord timestamps
  reply = reply
    ?.replace(/leaving (?:at )?<t:(\d+):[tR]>/g, (_m, sec: string) =>
      formatLeavingIn(Number(sec) * 1000, Date.now())
    )
    .replace(/transfers <t:(\d+):R>/g, (_m, sec: string) =>
      `transfers in ~${Math.max(1, Math.round(Number(sec) - Date.now() / 1000))}s`
    );
  if (!reply || !reply.includes("<@")) return reply;
  const namesById = new Map<string, string>();
  for (const state of states) {
    if (state.leaderId && state.leaderName) {
      namesById.set(state.leaderId, state.leaderName);
    }
    for (const s of state.spots) {
      if (s.occupant) namesById.set(s.occupant.id, s.occupant.ign || s.occupant.name);
      if (s.pendingOffer) {
        namesById.set(s.pendingOffer.user.id, s.pendingOffer.user.ign || s.pendingOffer.user.name);
      }
    }
    for (const q of state.queue) {
      namesById.set(q.user.id, q.user.ign || q.user.name);
    }
    if (state.leader) namesById.set(state.leader.id, state.leader.ign || state.leader.name);
  }
  return reply.replace(/<@!?([^>\s]+)>/g, (_m, rawId: string) => {
    const label = namesById.get(rawId);
    return label ? `**${label}**` : "another player";
  });
}

const ERROR_STATUS = new Map<string, number>([
  [ETA_FORBIDDEN_ERROR, 403],
  [REOPEN_FORBIDDEN_ERROR, 403],
  [LEADER_CLAIM_SEATED_ERROR, 403],
  [LEADER_CLAIM_JOIN_ERROR, 403],
  [LEADER_CLAIM_CANCEL_FORBIDDEN_ERROR, 403],
  [LEADER_CLAIM_COOLDOWN_ERROR, 409],
  [LEADER_CLAIM_OWN_PENDING_ERROR, 409],
  [LEADER_CLAIM_PENDING_ERROR, 409],
  [LEADER_CLAIM_NONE_ERROR, 409],
  [COVER_OFFER_ACTIVE_ERROR, 409]
]);

function extractBearerToken(request: Request, url: URL): string | null {
  const auth = request.headers.get("Authorization");
  if (auth && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim() || null;
  }
  return url.searchParams.get("token") || null;
}

const PARTNER_LIMIT = 20;
const PARTNER_WINDOW_MS = 60 * 1000;
const MAX_PARTNER_IPS = 5000;
const partnerHits = new Map<string, number[]>();
// Comfortably above one poll every 2.5s (24/min)
const VERIFY_LIMIT = 60;
const verifyHits = new Map<string, number[]>();

export function clearPartnerRateLimits(): void {
  partnerHits.clear();
  verifyHits.clear();
}

// Per-isolate sliding window. Returns the seconds to wait, or 0 when the request is allowed
function slidingRetryAfter(hitsByIp: Map<string, number[]>, limit: number, ip: string): number {
  const now = Date.now();
  const recent = (hitsByIp.get(ip) ?? []).filter((t) => now - t < PARTNER_WINDOW_MS);
  if (recent.length >= limit) {
    return Math.ceil((recent[0]! + PARTNER_WINDOW_MS - now) / 1000);
  }
  if (!hitsByIp.has(ip) && hitsByIp.size >= MAX_PARTNER_IPS) {
    for (const [key, hits] of hitsByIp) {
      if (now - hits[hits.length - 1]! >= PARTNER_WINDOW_MS) hitsByIp.delete(key);
    }
    const oldest = hitsByIp.keys().next().value;
    if (hitsByIp.size >= MAX_PARTNER_IPS && oldest !== undefined) hitsByIp.delete(oldest);
  }
  recent.push(now);
  hitsByIp.set(ip, recent);
  return 0;
}

function jsonWithCors(
  request: Request,
  data: unknown,
  status = 200,
  cacheControl = "no-store"
): Response {
  return Response.json(data, {
    status,
    headers: {
      ...corsHeaders(request),
      "Cache-Control": cacheControl
    }
  });
}

const VERIFY_UNAVAILABLE_ERROR = "IGN verification is temporarily unavailable. Please try again shortly.";
const VERIFY_EXPIRED_ERROR = "Verification code expired. Start a new check to get a fresh code.";

interface WebVerifyInput {
  ownerId: string;
  ign: string;
  world: World;
  code: string;
  checkToken: string;
}

async function readVerifyInput(request: Request, needsCode: boolean): Promise<WebVerifyInput | Response> {
  const fail = (error: string) => jsonWithCors(request, { ok: false, error }, 400);
  let body: { ownerId?: string; ign?: string; world?: string; code?: string; checkToken?: string };
  try {
    body = ((await request.json()) ?? {}) as typeof body;
  } catch {
    return fail("Invalid JSON body.");
  }
  const ign = String(body.ign ?? "").trim();
  const world: World = String(body.world ?? "Windia").toLowerCase() === "zenith" ? "Zenith" : "Windia";
  const ownerId = String(body.ownerId ?? "").trim();
  const code = String(body.code ?? "").trim();
  if (!IGN_RE.test(ign)) return fail("Enter a valid 2–13 character IGN.");
  // Discord IDs are public, and other prefixes would slip past the web owner cap
  if (!WEB_OWNER_ID_RE.test(ownerId)) return fail("Missing session ID.");
  if (needsCode && !VERIFY_CODE_RE.test(code)) return fail("Invalid verification code.");
  return { ownerId, ign, world, code, checkToken: String(body.checkToken ?? "") };
}

function rateLimitedResponse(request: Request, retryAfter: number): Response {
  const res = jsonWithCors(
    request,
    {
      ok: false,
      code: "RATE_LIMITED",
      reason: "rate_limited",
      error: "Too many verification requests. Please wait a moment and try again."
    },
    429
  );
  res.headers.set("Retry-After", String(retryAfter));
  res.headers.set("Access-Control-Expose-Headers", "Retry-After");
  return res;
}

function verifyFailure(request: Request, failure: ClassicRankVerifyFailure, world: World): Response {
  if (failure.reason === "rate_limited") return rateLimitedResponse(request, failure.retryAfter ?? 30);
  if (failure.reason === "no_scanner") {
    return jsonWithCors(
      request,
      {
        ok: false,
        code: "NO_SCANNER",
        error: `No ClassicRank Scanner is online on ${world} right now (likely maintenance or a patch). Please try again shortly.`
      },
      503
    );
  }
  if (failure.reason === "not_found") {
    return jsonWithCors(request, { ok: false, error: VERIFY_EXPIRED_ERROR }, 404);
  }
  return jsonWithCors(request, { ok: false, code: "VERIFY_UNAVAILABLE", error: VERIFY_UNAVAILABLE_ERROR }, 503);
}

function pendingBody(data: ClassicRankVerification, code: string) {
  return {
    ok: true,
    status: "pending",
    code,
    scanner: data.scanner,
    steps: data.steps,
    expiresAt: data.expiresAt,
    expiresIn: data.expiresIn
  };
}

function signWebVerifiedPass(env: Env, ownerId: string, record: VerifiedIgnRecord, exp: number): Promise<string> {
  return signVerifiedIgnToken(
    { ign: record.ign, world: record.world, ownerId, verifiedAt: record.verifiedAt, exp },
    env.DISCORD_BOT_TOKEN
  );
}

/** Trade a Discord-issued handoff token for a web verified pass. */
async function redeemVerifyHandoff(request: Request, env: Env): Promise<Response> {
  const fail = (status: number, error: string, code?: string) =>
    jsonWithCors(request, { ok: false, ...(code ? { code } : {}), error }, status);
  let body: { token?: unknown; ownerId?: unknown };
  try {
    body = ((await request.json()) ?? {}) as typeof body;
  } catch {
    return fail(400, "Invalid JSON body.");
  }
  const ownerId = String(body.ownerId ?? "").trim();
  if (!WEB_OWNER_ID_RE.test(ownerId)) return fail(400, "Missing session ID.");
  const token = String(body.token ?? "").trim();
  if (!token) return fail(400, "Missing sync token.");
  const payload = await verifyVerifyHandoffToken(token, env.DISCORD_BOT_TOKEN);
  if (!payload) {
    return fail(
      401,
      "This sync link has expired or is invalid. Run /map verify in Discord for a fresh link.",
      "HANDOFF_EXPIRED"
    );
  }
  // Ownership may have been released or taken over since the link was made, so the
  // directory checks the Discord owner and adds the browser in one transaction
  const claimed = await claimVerifiedIgn(env, payload.ign, payload.w, ownerId, {
    requireOwnerId: `discord:${payload.d}`
  }).catch(() => null);
  if (claimed && !claimed.ok && claimed.status === 403) return fail(403, claimed.error, "HANDOFF_REVOKED");
  if (!claimed?.ok) {
    return fail(503, "IGN verification is temporarily unavailable. Please try again shortly.", "VERIFY_UNAVAILABLE");
  }
  const { record } = claimed;
  const { verifiedAt } = record;
  const verifiedToken = await signWebVerifiedPass(env, ownerId, record, verifiedAt + VERIFIED_PASS_TTL_MS);
  const lookup = await lookupClassicRankCharacter(record.ign, record.world, fetch, env.CLASSICRANK_API_KEY).catch(
    () => null
  );
  const character = lookup?.ok ? lookup.character : null;
  return jsonWithCors(request, {
    ok: true,
    ign: record.ign,
    world: record.world,
    verifiedToken,
    verifiedAt,
    photoUrl: character?.photoUrl ?? null,
    level: character?.level ?? null,
    job: character?.job ?? null,
    guild: character?.guild ?? null
  });
}

async function completeWebVerification(
  request: Request,
  env: Env,
  ign: string,
  world: World,
  ownerId: string,
  extra: { via: string; message?: string }
): Promise<Response> {
  const claimed = await claimVerifiedIgn(env, ign, world, ownerId);
  if (!claimed.ok) {
    return jsonWithCors(request, { ok: false, error: claimed.error }, 409);
  }
  const { record } = claimed;
  const verifiedToken = await signWebVerifiedPass(env, record.ownerId, record, Date.now() + VERIFIED_PASS_TTL_MS);
  return jsonWithCors(request, {
    ok: true,
    status: "verified",
    ign: record.ign,
    world: record.world,
    verifiedAt: record.verifiedAt,
    verifiedToken,
    ...extra
  });
}

// Least-privilege bot permissions: View Channel (1<<10), Send Messages (1<<11),
// Attach Files (1<<15), Read Message History (1<<16), Create Public Threads (1<<35),
// Send Messages in Threads (1<<38). Sums to 309237746688.
export const DISCORD_BOT_PERMISSIONS =
  (1n << 10n) | (1n << 11n) | (1n << 15n) | (1n << 16n) | (1n << 35n) | (1n << 38n);

export async function handleWebApiRequest(
  request: Request,
  url: URL,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  // 0. Discord bot invite (OAuth2 authorize redirect)
  if (request.method === "GET" && url.pathname === "/api/web/discord-invite") {
    const appId = env.DISCORD_APPLICATION_ID?.trim() || "";
    if (!/^\d{17,22}$/.test(appId)) {
      return jsonWithCors(request, { ok: false, error: "Discord bot invite is not configured." }, 503);
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: `https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot+applications.commands&permissions=${DISCORD_BOT_PERMISSIONS.toString()}`,
        "Cache-Control": "no-store"
      }
    });
  }

  // 1. Presets metadata
  if (request.method === "GET" && url.pathname === "/api/web/presets") {
    const presets = MAP_PRESETS.map((p) => ({
      slug: p.slug,
      name: p.name,
      shortName: p.shortName,
      aspect: p.aspect,
      spots: p.spots
    }));
    return jsonWithCors(request, { ok: true, presets });
  }

  // 2. Preset minimap PNG image
  const mapMatch = url.pathname.match(/^\/api\/web\/maps\/([a-z0-9_-]+)\.png$/i);
  if (request.method === "GET" && mapMatch) {
    const slug = mapMatch[1]!;
    const asset = Object.hasOwn(MAP_PNG_ASSETS, slug) ? MAP_PNG_ASSETS[slug] : undefined;
    if (!asset?.dataUri) {
      return new Response("Not Found", { status: 404, headers: corsHeaders(request) });
    }
    const base64 = asset.dataUri.replace(/^data:image\/png;base64,/, "");
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, {
      status: 200,
      headers: {
        ...corsHeaders(request),
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400"
      }
    });
  }

  // 3. ClassicRank character lookup proxy (+ verified status)
  if (request.method === "GET" && url.pathname === "/api/web/classicrank") {
    const rawIgn = (url.searchParams.get("ign") ?? "").trim();
    const rawWorld = (url.searchParams.get("world") ?? "Windia").trim();
    const world: World = rawWorld.toLowerCase() === "zenith" ? "Zenith" : "Windia";
    const result = await lookupClassicRankCharacter(rawIgn, world, fetch, env.CLASSICRANK_API_KEY);
    if (!result.ok) {
      return jsonWithCors(request, { ok: false, reason: result.reason }, 200);
    }
    const ver = await lookupVerifiedIgn(env, result.character.ign, result.character.world);
    return jsonWithCors(request, {
      ok: true,
      character: result.character,
      guild: result.character.guild ?? null,
      isVerifiedBySomeone: Boolean(ver)
    });
  }

  if (
    request.method === "GET" &&
    (url.pathname === "/api/web/classicrank/batch" || url.pathname === "/api/web/classicrank/guild")
  ) {
    const rawWorld = (url.searchParams.get("world") ?? "Windia").trim().toLowerCase();
    if (rawWorld !== "windia" && rawWorld !== "zenith") {
      return jsonWithCors(request, { ok: false, error: "Invalid world." }, 400);
    }
    const world: World = rawWorld === "zenith" ? "Zenith" : "Windia";
    const apiKey = env.CLASSICRANK_API_KEY?.trim() || "";
    const retryAfter = slidingRetryAfter(partnerHits, PARTNER_LIMIT, request.headers.get("CF-Connecting-IP") ?? "unknown");
    if (retryAfter > 0) {
      const limited = jsonWithCors(request, { ok: false, reason: "rate_limited" }, 429);
      limited.headers.set("Retry-After", String(retryAfter));
      return limited;
    }

    if (url.pathname === "/api/web/classicrank/batch") {
      const names = (url.searchParams.get("names") ?? "")
        .split(",")
        .map((n) => n.trim())
        .filter((n) => IGN_RE.test(n));
      if (names.length === 0 || new Set(names.map((n) => n.toLowerCase())).size > MAX_BATCH_NAMES) {
        return jsonWithCors(request, { ok: false, error: `Provide 1-${MAX_BATCH_NAMES} valid IGNs.` }, 400);
      }
      const result = await lookupClassicRankCharactersBatch(names, world, apiKey);
      const body = { ok: true, world, characters: result.characters };
      if (result.ok) {
        const found = new Set(result.characters.map((c) => c.ign.toLowerCase()));
        const complete = names.every((n) => found.has(n.toLowerCase()));
        return jsonWithCors(request, body, 200, complete ? "public, max-age=1800" : "no-store");
      }
      // Without a key, degrade to what is cached; failures are never publicly cacheable
      if (!apiKey && result.reason !== "rate_limited") return jsonWithCors(request, body);
      return jsonWithCors(
        request,
        { ok: false, reason: result.reason, characters: result.characters },
        result.reason === "rate_limited" ? 429 : 503
      );
    }

    const result = await lookupClassicRankGuild(url.searchParams.get("name") ?? "", world, apiKey);
    if (!result.ok) {
      const status = { invalid_name: 400, not_found: 404, rate_limited: 429, unavailable: 503, no_api_key: 503 };
      return jsonWithCors(request, { ok: false, reason: result.reason }, status[result.reason]);
    }
    return jsonWithCors(request, { ok: true, guild: result.guild }, 200, "public, max-age=900");
  }

  // 3b. ClassicRank Scanner whisper IGN verification endpoints (Web)
  if (request.method === "GET" && url.pathname === "/api/web/verify/status") {
    const rawIgn = (url.searchParams.get("ign") ?? "").trim();
    const world: World =
      (url.searchParams.get("world") ?? "Windia").toLowerCase() === "zenith" ? "Zenith" : "Windia";
    const verifiedToken = extractBearerToken(request, url);
    if (!IGN_RE.test(rawIgn)) {
      return jsonWithCors(request, { ok: false, error: "Invalid IGN." }, 400);
    }
    const rec = await lookupVerifiedIgn(env, rawIgn, world);
    const tok = await verifyVerifiedIgnToken(verifiedToken, env.DISCORD_BOT_TOKEN);
    const ownedByCaller = Boolean(
      rec &&
        tok &&
        isVerifiedOwner(rec, tok.ownerId) &&
        tok.world === rec.world &&
        tok.ign.toLowerCase() === rec.ign.toLowerCase()
    );
    return jsonWithCors(request, {
      ok: true,
      verified: Boolean(rec),
      ownedByCaller,
      verifiedAt: rec?.verifiedAt ?? null
    });
  }

  if (request.method === "POST" && /^\/api\/web\/verify\/(start|poll|swap|handoff)$/.test(url.pathname)) {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const retryAfter = slidingRetryAfter(verifyHits, VERIFY_LIMIT, ip);
    if (retryAfter > 0) return rateLimitedResponse(request, retryAfter);
  }

  if (request.method === "POST" && url.pathname === "/api/web/verify/handoff") {
    return redeemVerifyHandoff(request, env);
  }

  if (request.method === "POST" && url.pathname === "/api/web/verify/start") {
    if (!env.CLASSICRANK_API_KEY?.trim()) {
      return verifyFailure(request, { ok: false, reason: "unavailable" }, "Windia");
    }
    const input = await readVerifyInput(request, false);
    if (input instanceof Response) return input;
    const { ownerId, ign, world } = input;
    const notFound = () =>
      jsonWithCors(request, { ok: false, error: `Could not find ${ign} on ${world} in ClassicRank.` }, 404);
    const lookup = await lookupClassicRankCharacter(ign, world, fetch, env.CLASSICRANK_API_KEY);
    // A character without a portrait still exists and can whisper, and verification
    // is not subject to the lookup rate limit: the verify call names the character
    if (!lookup.ok && lookup.reason !== "no_photo" && lookup.reason !== "rate_limited") {
      if (lookup.reason === "not_found") return notFound();
      return verifyFailure(request, { ok: false, reason: "unavailable" }, world);
    }
    const lookedUp = lookup.ok ? lookup.character.ign : ign;
    const ref = newVerifyRef();
    const started = await startClassicRankVerify({ world, name: lookedUp, ref }, env.CLASSICRANK_API_KEY);
    if (!started.ok) {
      return started.reason === "not_found" ? notFound() : verifyFailure(request, started, world);
    }
    const data = started.data;
    const canonicalIgn = lookup.ok ? lookedUp : (data.name ?? lookedUp);
    if (data.status === "verified") {
      // No whisper happened, so this cannot add an owner to a character someone else proved
      const existing = await lookupVerifiedIgn(env, canonicalIgn, world);
      if (existing && !isVerifiedOwner(existing, ownerId)) {
        return jsonWithCors(
          request,
          { ok: false, error: `${canonicalIgn} (${world}) is already ✓ Verified by another player.` },
          409
        );
      }
      return completeWebVerification(request, env, canonicalIgn, world, ownerId, {
        via: data.via ?? "classicrank",
        message: data.message ?? "You verified on ClassicRank! Welcome in"
      });
    }
    if (data.status !== "pending") return verifyFailure(request, { ok: false, reason: "unavailable" }, world);
    const checkToken = await signVerifyCheckToken(
      { ref, ownerId, ign: canonicalIgn, world, exp: Date.now() + CHECK_TOKEN_TTL_MS },
      env.DISCORD_BOT_TOKEN
    );
    return jsonWithCors(request, { ...pendingBody(data, data.code!), ign: canonicalIgn, world, checkToken });
  }

  if (
    request.method === "POST" &&
    (url.pathname === "/api/web/verify/poll" || url.pathname === "/api/web/verify/swap")
  ) {
    const input = await readVerifyInput(request, true);
    if (input instanceof Response) return input;
    const { ownerId, ign, world, code } = input;
    const wrongCheck = () =>
      jsonWithCors(request, { ok: false, error: "This verification code belongs to a different check." }, 403);
    const tok = await verifyVerifyCheckToken(input.checkToken, env.DISCORD_BOT_TOKEN);
    if (!tok || tok.ownerId !== ownerId || tok.ign.toLowerCase() !== ign.toLowerCase() || tok.world !== world) {
      return wrongCheck();
    }
    const polled = await pollClassicRankVerify(code, env.CLASSICRANK_API_KEY);
    if (!polled.ok) return verifyFailure(request, polled, world);
    const { data } = polled;
    if (
      data.ref !== tok.ref ||
      data.name?.toLowerCase() !== ign.toLowerCase() ||
      data.world !== world.toLowerCase()
    ) {
      return wrongCheck();
    }

    // A swap can find that the check finished or expired meanwhile
    let current = data;
    if (url.pathname === "/api/web/verify/swap" && data.status === "pending") {
      const swapped = await swapClassicRankVerify(code, env.CLASSICRANK_API_KEY);
      if (!swapped.ok) return verifyFailure(request, swapped, world);
      current = swapped.data;
    }

    if (current.status === "expired") {
      return jsonWithCors(request, { ok: true, status: "expired", error: VERIFY_EXPIRED_ERROR });
    }
    if (current.status === "pending") {
      return jsonWithCors(request, {
        ...pendingBody(current, current === data ? code : current.code!),
        ...(current === data ? { heard: data.heard, note: data.note } : {})
      });
    }
    return completeWebVerification(request, env, data.name!, world, ownerId, {
      via: current.via ?? data.via ?? "whisper"
    });
  }

  // Retired screenshot flow: tell stale clients what replaced it
  if (request.method === "POST" && url.pathname === "/api/web/verify/submit") {
    return jsonWithCors(
      request,
      {
        ok: false,
        code: "VERIFY_UPGRADED",
        error: "Screenshot verification was replaced by ClassicRank whisper verification. Refresh the page and start again."
      },
      410
    );
  }

  if (request.method === "POST" && url.pathname === "/api/web/verify/release") {
    let body: { verifiedToken?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }
    const tok = await verifyVerifiedIgnToken(body.verifiedToken, env.DISCORD_BOT_TOKEN);
    if (!tok) {
      return jsonWithCors(request, { ok: false, error: "Invalid verified token." }, 401);
    }
    await releaseVerifiedIgn(env, tok.ign, tok.world, tok.ownerId);
    return jsonWithCors(request, { ok: true });
  }

  // 4. Private link-only lookup for caller's own known room codes (no public global lobby)
  if (request.method === "GET" && url.pathname === "/api/web/rooms") {
    const rawCodes = (url.searchParams.get("codes") ?? "").trim();
    if (!rawCodes) {
      return jsonWithCors(request, { ok: true, rooms: [] });
    }
    const codes = Array.from(
      new Set(
        rawCodes
          .split(",")
          .map((c) => c.trim())
          .filter((c) => /^[a-z0-9_-]{4,24}$/i.test(c))
      )
    ).slice(0, 12);
    const includeClosed = url.searchParams.get("includeClosed") === "1";
    const lookup = includeClosed ? savedRoomListing : lookupDirectoryEntry;
    let resolved: (DirectoryRoomEntry | null)[];
    try {
      resolved = await Promise.all(codes.map(code => lookup(env, code)));
    } catch {
      return jsonWithCors(request, { ok: false, error: "Could not refresh saved queues. Please retry." }, 503);
    }
    const now = Date.now();
    const rooms = resolved
      .filter(
        (entry): entry is DirectoryRoomEntry =>
          entry !== null && (includeClosed || entry.status === "active") && entry.expiresAt > now
      )
      .map((entry) => ({
        code: entry.code,
        source: entry.source,
        mapSlug: entry.mapSlug,
        mapName: entry.mapName,
        shortName: entry.shortName,
        ch: entry.ch,
        world: entry.world,
        activeCount: entry.activeCount,
        spotCount: entry.spotCount,
        queueCount: entry.queueCount,
        isPublic: entry.isPublic,
        status: entry.status,
        updatedAt: entry.updatedAt,
        expiresAt: entry.expiresAt
      }));
    return jsonWithCors(request, { ok: true, rooms });
  }

  // 5. Create standalone web room
  if (request.method === "POST" && url.pathname === "/api/web/rooms") {
    let body: {
      mapSlug?: string;
      mapName?: string;
      ch?: number;
      world?: string;
      platforms?: string;
      spots?: PresetSpot[];
      isPublic?: boolean;
      creator?: {
        id?: string;
        ign?: string;
        name?: string;
        maplePhotoUrl?: string | null;
        level?: number | null;
        verifiedToken?: string | null;
      };
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }

    const ch = Number(body.ch);
    if (!Number.isInteger(ch) || ch < 1 || ch > MAX_CHANNEL) {
      return jsonWithCors(request, { ok: false, error: `Channel must be 1–${MAX_CHANNEL}.` }, 400);
    }
    const world: World =
      String(body.world ?? "Windia").toLowerCase() === "zenith" ? "Zenith" : "Windia";
    const rawIgn = String(body.creator?.ign ?? body.creator?.name ?? "").trim();
    if (!IGN_RE.test(rawIgn)) {
      return jsonWithCors(
        request,
        { ok: false, error: "Link a valid 2–13 character MapleStory Classic IGN first." },
        400
      );
    }

    const preset = body.mapSlug ? resolvePreset(body.mapSlug) : null;
    const parsedFromText = body.platforms ? parseCustomPlatforms(body.platforms, preset) : [];
    const providedSpots = Array.isArray(body.spots) && body.spots.length > 0 ? body.spots : [];
    const spots =
      parsedFromText.length > 0
        ? parsedFromText
        : providedSpots.length > 0
          ? providedSpots
          : preset?.spots ?? [];
    if (hasInvalidCoords(spots)) {
      return jsonWithCors(request, { ok: false, error: "Invalid spot coordinates." }, 400);
    }
    if (spots.length === 0) {
      return jsonWithCors(
        request,
        { ok: false, error: "Pick a map preset or enter 1–8 comma-separated platforms." },
        400
      );
    }

    const ownership = await resolveWebIgnOwnership(
      env,
      rawIgn,
      world,
      body.creator?.verifiedToken
    );
    if (!ownership.ok) {
      return jsonWithCors(request, { ok: false, error: ownership.error }, ownership.status);
    }

    // `ign_`, `guest_` and Discord IDs are reserved; a new room may only be led by a browser ID
    const rawCreatorId: unknown = body.creator?.id;
    if (rawCreatorId != null && !isWebUserId(rawCreatorId)) {
      return jsonWithCors(request, { ok: false, error: "Invalid player session." }, 400);
    }
    const creatorId = rawCreatorId ?? `web_${crypto.randomUUID().slice(0, 12)}`;
    const creator: UserRef = {
      id: creatorId,
      name: sanitizeLabel(rawIgn, 16) || "Player",
      avatar: null,
      ign: sanitizeLabel(rawIgn, 16) || "Player",
      maplePhotoUrl: body.creator?.maplePhotoUrl ?? null,
      ...(typeof body.creator?.level === "number" ? { level: body.creator.level } : {}),
      ...(ownership.verified ? { verified: true, verifiedWorld: world } : {})
    };
    const mapName = preset
      ? preset.name
      : sanitizeLabel(String(body.mapName ?? ""), 56) || "Custom Map";
    const shortName = preset
      ? preset.shortName
      : sanitizeLabel(String(body.mapName ?? ""), 14) || "Map";
    const mapSlug = preset ? preset.slug : "custom";
    // Queues are strictly private to each party (accessible only via link/code)
    const isPublic = false;

    // The room's own object refuses a code whose room is still active, so creation needs no extra lookup
    let code = "";
    let doName = "";
    let roomId = "";
    let openData: (RoomCommandResponse & { state?: RoomState }) | null = null;
    for (let attempt = 0; attempt < ROOM_CODE_ATTEMPTS; attempt++) {
      code = generateWebRoomCode();
      doName = `web:${code}`;
      roomId = `w_${code}`;
      const stub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));
      const openRes = await stub.fetch("https://room.internal/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "open_web",
          // Unique per request: a repeated code must not replay the other room's cached response
          interactionId: `webopen:${code}:${crypto.randomUUID()}`,
          roomId,
          webCode: code,
          mapSlug,
          mapName,
          shortName,
          ch,
          world,
          spots,
          creator,
          isPublic
        } satisfies RoomCommand)
      });
      if (!openRes.ok) {
        return jsonWithCors(request, { ok: false, error: "Could not create room." }, 500);
      }
      openData = (await openRes.json()) as RoomCommandResponse & { state?: RoomState };
      if (!openData.codeTaken) break;
    }
    if (!openData || openData.codeTaken) {
      return jsonWithCors(request, { ok: false, error: "Could not create room." }, 500);
    }
    if (!openData.ok || !openData.state) {
      return jsonWithCors(request, { ok: false, error: openData.reply }, 400);
    }

    const regWork = upsertDirectoryEntry(env, openData.state, code, doName, isPublic);
    if (ctx) ctx.waitUntil(regWork);
    else await regWork;

    const leaderToken = await signWebToken(
      {
        code,
        doName,
        r: roomId,
        u: creator.id,
        name: creator.ign || creator.name,
        ign: creator.ign ?? null,
        photo: creator.maplePhotoUrl ?? null,
        ...(creator.level != null ? { level: creator.level } : {}),
        v: creator.verified ? 1 : 0,
        m: 0,
        exp: Date.now() + WEB_TOKEN_TTL_MS
      },
      env.DISCORD_BOT_TOKEN
    );

    return jsonWithCors(
      request,
      {
        ok: true,
        code,
        state: sanitizeRoomForWeb(openData.state),
        leaderToken,
        sessionToken: leaderToken,
        userId: opaqueRoomUserId(openData.state, creator.id),
        role: "leader"
      },
      201
    );
  }

  // Room-scoped endpoints: /api/web/rooms/:code(/ws|/action)?
  const roomMatch = url.pathname.match(/^\/api\/web\/rooms\/([a-z0-9_-]{4,24})(?:\/(ws|action))?$/i);
  if (!roomMatch) {
    return new Response("Not Found", { status: 404, headers: corsHeaders(request) });
  }
  const code = roomMatch[1]!;
  const subAction = roomMatch[2] ?? "";

  const rawToken = extractBearerToken(request, url);
  const tokenPayload = await verifyWebToken(rawToken, env.DISCORD_BOT_TOKEN);
  // Only a Discord-board code without a signed token needs the directory to find its room
  const doName =
    (tokenPayload && tokenPayload.code === code ? tokenPayload.doName : null) ||
    (!code.toLowerCase().startsWith("dc")
      ? `web:${code}`
      : (await lookupDirectoryEntry(env, code))?.doName);

  if (!doName) {
    return jsonWithCors(request, { ok: false, error: "Room not found or expired." }, 404);
  }
  const stub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));

  // 6. Real-time WebSocket upgrade
  if (subAction === "ws" && request.method === "GET") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426, headers: corsHeaders(request) });
    }
    // A Discord room's code is checked inside the object, in the same turn that accepts the socket
    const query = doName.startsWith("web:") ? "" : `?discordCode=${encodeURIComponent(code)}`;
    const wsRes = await stub.fetch(`https://room.internal/ws${query}`, {
      headers: request.headers
    });
    if (wsRes.status === 101) return wsRes;
    return jsonWithCors(
      request,
      { ok: false, error: wsRes.status === 404 ? "This map queue is no longer active." : "Could not load room." },
      wsRes.status
    );
  }

  // 7. Fetch live room state + caller role
  if (!subAction && request.method === "GET") {
    const candidateUserId = tokenPayload && tokenPayload.code === code ? tokenPayload.u : null;
    const candidateRoomId = tokenPayload && tokenPayload.code === code ? tokenPayload.r : null;
    const stateUrl =
      candidateUserId && candidateRoomId
        ? `https://room.internal/state?ensureAliasFor=${encodeURIComponent(candidateUserId)}&roomId=${encodeURIComponent(candidateRoomId)}`
        : "https://room.internal/state";
    const lookupIgn = createIgnLookup(env);
    const passToken = request.headers.get("X-Verified-Token");
    const [stateRes] = await Promise.all([
      stub.fetch(stateUrl),
      prefetchPassOwnership(env, lookupIgn, passToken)
    ]);
    if (!stateRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Could not load room." }, 500);
    }
    let { state } = (await stateRes.json()) as { state: RoomState | null };
    if (!state) {
      return jsonWithCors(request, { ok: false, error: "Room not found." }, 404);
    }
    if (!doName.startsWith("web:") && (state.status === "opening" || isStaleDiscordCode(state, code))) {
      return jsonWithCors(request, { ok: false, error: "This map queue is no longer active." }, 404);
    }
    const validGetTok =
      tokenPayload && tokenPayload.code === code && tokenPayload.r === state.roomId
        ? tokenPayload
        : null;
    const callerId = validGetTok ? validGetTok.u : null;
    const isMod = validGetTok ? validGetTok.m === 1 : false;
    const liveIgn = await resolveLiveVerifiedIgn(env, state.world, passToken, lookupIgn);
    if (validGetTok) {
      const sessionActor: UserRef = {
        id: validGetTok.u,
        name: validGetTok.name,
        avatar: null,
        ign: validGetTok.ign ?? validGetTok.name,
        maplePhotoUrl: validGetTok.photo ?? null
      };
      if (await persistLateLeaderProof(stub, state, sessionActor, liveIgn)) {
        const fresh = await stub.fetch("https://room.internal/state");
        if (!fresh.ok) {
          return jsonWithCors(request, { ok: false, error: "Could not load room." }, 500);
        }
        const refreshed = ((await fresh.json()) as { state: RoomState | null }).state;
        // The channel may have opened a replacement board since the first read
        if (
          !refreshed ||
          refreshed.roomId !== state.roomId ||
          (!doName.startsWith("web:") && isStaleDiscordCode(refreshed, code))
        ) {
          return jsonWithCors(request, { ok: false, error: "This map queue is no longer active." }, 404);
        }
        state = refreshed;
      }
    }
    const canManage = canManageRoom(
      state,
      {
        id: callerId ?? "",
        ...(liveIgn ? { ign: liveIgn, verified: true, verifiedWorld: state.world } : {})
      },
      isMod
    );
    const managerDiscord = !!callerId && discordManager(state, callerId);
    const managerOnly = !canManage && (managerDiscord || await validManager(state, request.headers.get("X-Manager-Token"), env.DISCORD_BOT_TOKEN));
    return jsonWithCors(request, {
      ok: true,
      code,
      state: sanitizeRoomForWeb(state),
      canManage: canManage || managerOnly,
      managerOnly,
      managerDiscord,
      isMod,
      userId: callerId ? opaqueRoomUserId(state, callerId) : null
    });
  }

  // 8. Mutate room state (Web <-> Discord 2-way synced!)
  if (subAction === "action" && request.method === "POST") {
    let body: WebActionBody;
    try {
      body = (await request.json()) as WebActionBody;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }

    const lookupIgn = createIgnLookup(env);
    const rawPass: unknown =
      body.actor?.verifiedToken ?? body.verifiedToken ?? request.headers.get("X-Verified-Token");
    const verifiedToken = typeof rawPass === "string" ? rawPass : null;
    const [stateRes] = await Promise.all([
      stub.fetch("https://room.internal/state"),
      prefetchPassOwnership(env, lookupIgn, verifiedToken)
    ]);
    if (!stateRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Could not load room." }, 500);
    }
    const { state } = (await stateRes.json()) as { state: RoomState | null };
    if (
      !state ||
      (state.status !== "active" && body.action !== "reopen") ||
      (!doName.startsWith("web:") && isStaleDiscordCode(state, code))
    ) {
      return jsonWithCors(request, { ok: false, error: "This map queue is no longer active." }, 404);
    }

    const validTok = tokenPayload && tokenPayload.code === code && tokenPayload.r === state.roomId
      ? tokenPayload
      : null;

    const secret = env.DISCORD_BOT_TOKEN;
    if (body.action === "manager_redeem") {
      const result = await managerAccess(stub, state, secret, body.action,
        { id: "", name: "Manager", avatar: null }, false, body.managerCode);
      // A grant never creates or replaces a participant session.
      return jsonWithCors(request, result.ok
        ? { ok: true, managerToken: result.managerToken, managerVersion: state.managerVersion }
        : { ok: false, error: result.reply }, result.ok ? 200 : 403);
    }
    const managerToken = request.headers.get("X-Manager-Token");
    const delegated = await validManager(state, managerToken, secret);
    const expiredManager = () => jsonWithCors(request,
      { ok: false, error: "Manager access ended. Ask the Party Leader for the current code.", canManage: false }, 403);
    const resolvedActor = await resolveWebActionActor({
      delegated: delegated && managerActions.has(body.action ?? ""),
      env,
      state,
      code,
      body,
      rawToken,
      tokenPayload,
      validTok,
      verifiedToken,
      lookupIgn
    });
    if (!resolvedActor.ok) {
      if (managerToken && !delegated && managerActions.has(body.action ?? "") && resolvedActor.body.canManage === false) {
        return expiredManager();
      }
      // A failed personal action does not invalidate a valid manager grant.
      const failure = delegated && resolvedActor.body.canManage === false
        ? { ...resolvedActor.body, canManage: true }
        : resolvedActor.body;
      return jsonWithCors(request, failure, resolvedActor.status);
    }
    const { actor, authActor, isMod, reissueToken, canEstablishSession, liveIgn } = resolvedActor;

    const scope = (["all", "seat", "queue", "offer"] as const).find((s) => s === body.scope);
    if (
      (body.action === "leave" || body.action === "remove") &&
      body.scope !== undefined &&
      !scope
    ) {
      return jsonWithCors(request, { ok: false, error: "Invalid scope." }, 400);
    }

    const interactionId = `web:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    if (validTok) await persistLateLeaderProof(stub, state, actor, liveIgn);

    if (isAccessOperation(body.action)) {
      const result = await managerAccess(stub, state, secret, body.action, authActor, isMod);
      return jsonWithCors(request, result.ok
        ? { ok: true, managerCode: result.managerCode, state: sanitizeRoomForWeb(result.state!), canManage: true, managerOnly: false }
        : { ok: false, error: result.reply }, result.ok ? 200 : 403);
    }
    const built = await buildWebActionCommand({
      env,
      state,
      body,
      actor,
      authActor,
      isMod,
      interactionId,
      scope,
      lookupIgn
    });
    if (!built.ok) {
      return jsonWithCors(request, { ok: false, error: built.error }, built.status);
    }
    const cmd = built.cmd;
    if (delegated && managerActions.has(cmd.type)) cmd.managerGrantVersion = state.managerVersion;

    const cmdRes = await stub.fetch("https://room.internal/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cmd)
    });
    if (!cmdRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Room command failed." }, 500);
    }
    const result = (await cmdRes.json()) as RoomCommandResponse & { state?: RoomState };
    if (!result.ok && !result.state && (delegated || (validTok && discordManager(state, validTok.u)))) {
      return expiredManager();
    }
    const latestState = result.state ?? state;
    // A no-op adopt_guest changes nothing, so it must not register the caller anywhere
    const mutated = result.ok && (body.action !== "adopt_guest" || result.adopted === true);
    const hasRoomSession = Boolean(validTok || (canEstablishSession && mutated));
    // A reopen relists itself inside the room, which also settles who holds the code
    if (mutated && result.state && body.action !== "reopen") {
      const updateDir = upsertDirectoryEntry(
        env,
        result.state,
        code,
        doName,
        false
      );
      if (ctx) ctx.waitUntil(updateDir);
      else await updateDir;
    }

    // Issue or refresh a signed session token when a web player joins or adopts a guest seat!
    let nextToken: string | undefined;
    if (mutated && ((canEstablishSession && !validTok) || reissueToken)) {
      nextToken = await signWebToken(
        {
          code,
          doName,
          r: latestState.roomId,
          u: actor.id,
          name: actor.ign || actor.name,
          ign: actor.ign ?? null,
          photo: actor.maplePhotoUrl ?? null,
          ...(actor.level != null ? { level: actor.level } : {}),
          v: actor.verified ? 1 : 0,
          m: isMod ? 1 : 0,
          exp: Date.now() + WEB_TOKEN_TTL_MS
        },
        env.DISCORD_BOT_TOKEN
      );
    }

    const fullAccess = canManageRoom(latestState, authActor, isMod);
    const managerDiscord = !!validTok && discordManager(latestState, validTok.u);
    const managerOnly = !fullAccess && (managerDiscord || (delegated && latestState.status === "active" &&
      latestState.managerVersion === state.managerVersion));
    if (!result.ok && !fullAccess && !managerOnly && managerActions.has(cmd.type) &&
      (managerToken || (validTok && discordManager(state, validTok.u)))) return expiredManager();
    const stale = !result.ok && result.reply === ETA_STALE_ERROR;
    return jsonWithCors(
      request,
      {
        ok: result.ok,
        ...(stale ? { error: result.reply } : {}),
        reply: sanitizeWebReply(result.reply, state, latestState),
        state: sanitizeRoomForWeb(latestState),
        canManage: fullAccess || managerOnly,
        managerOnly,
        managerDiscord,
        // A proof-only caller has no participant identity to hand back
        userId:
          hasRoomSession && (mutated || latestState.publicAliases?.[actor.id])
            ? opaqueRoomUserId(latestState, actor.id)
            : null,
        ...(nextToken ? { sessionToken: nextToken, leaderToken: nextToken } : {})
      },
      result.ok
        ? 200
        : stale
          ? 409
          : result.reply.startsWith(COVER_COOLDOWN_PREFIX)
            ? 429
            : (ERROR_STATUS.get(result.reply) ?? 400)
    );
  }

  return new Response("Not Found", { status: 404, headers: corsHeaders(request) });
}
