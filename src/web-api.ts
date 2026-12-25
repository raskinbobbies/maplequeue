import type { Env, PresetSpot, RoomState, UserRef, World } from "./types.ts";
import { MAP_PRESETS, parseCustomPlatforms, resolvePreset } from "./presets.ts";
import { MAP_PNG_ASSETS } from "./map-assets.ts";
import { lookupClassicRankCharacter, IGN_RE } from "./classicrank.ts";
import { sanitizeLabel } from "./discord-security.ts";
import { canManageRoom } from "./state.ts";
import {
  parseBase64DataUrl,
  signVerifiedIgnToken,
  VERIFIED_PASS_TTL_MS,
  verifyScreenshotWithGemini,
  verifyVerifiedIgnToken,
  type VerifiedIgnRecord,
  type VerifyChallenge
} from "./verify.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";

export const WEB_APP_ORIGIN = "https://maplelounge.app";
export const WEB_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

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
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

export interface WebRoomTokenPayload {
  code: string;
  doName: string;
  r: string; // roomId
  u: string; // userId
  name: string;
  ign?: string | null;
  photo?: string | null;
  v?: 0 | 1; // verified IGN badge
  m: 0 | 1; // isMod / web leader override
  exp: number;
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

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importWebHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`maplequeue-web-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signWebToken(
  payload: WebRoomTokenPayload,
  secret: string
): Promise<string> {
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importWebHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64))
  );
  return `${payloadB64}.${bytesToBase64Url(sig)}`;
}

export async function verifyWebToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now()
): Promise<WebRoomTokenPayload | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await importWebHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!valid) return null;
  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!payloadBytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as Partial<WebRoomTokenPayload>;
    if (
      !parsed ||
      typeof parsed.code !== "string" ||
      typeof parsed.doName !== "string" ||
      typeof parsed.r !== "string" ||
      typeof parsed.u !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.exp !== "number" ||
      now > parsed.exp
    ) {
      return null;
    }
    return {
      code: parsed.code,
      doName: parsed.doName,
      r: parsed.r,
      u: parsed.u,
      name: parsed.name,
      ign: parsed.ign ?? null,
      photo: parsed.photo ?? null,
      v: parsed.v === 1 ? 1 : 0,
      m: parsed.m === 1 ? 1 : 0,
      exp: parsed.exp
    };
  } catch {
    return null;
  }
}

export function generateRoomCode(prefix = ""): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = prefix;
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function buildDiscordWebRoomCode(guildId: string, channelId: string): string {
  // Deterministic 10-char code for a Discord channel so the link stays stable for its room
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  const str = `${guildId}:${channelId}`;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 2246822519) >>> 0;
  }
  return `dc${h1.toString(36).padStart(6, "0").slice(0, 5)}${h2.toString(36).padStart(6, "0").slice(0, 5)}`;
}

export function buildWebRoomUrl(code: string, token?: string): string {
  const base = `${WEB_APP_ORIGIN}/queue/${encodeURIComponent(code)}`;
  return token ? `${base}?t=${encodeURIComponent(token)}` : base;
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

export function getDirectoryStub(env: Env): DurableObjectStub {
  return env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName("global:web_directory"));
}

export async function lookupVerifiedIgn(
  env: Env,
  ign: string,
  world: World
): Promise<VerifiedIgnRecord | null> {
  if (!ign) return null;
  try {
    const res = await getDirectoryStub(env).fetch(
      `https://room.internal/verified-ign?ign=${encodeURIComponent(ign)}&world=${encodeURIComponent(world)}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { record?: VerifiedIgnRecord | null };
    return data.record ?? null;
  } catch {
    return null;
  }
}

export async function claimVerifiedIgn(
  env: Env,
  ign: string,
  world: World,
  ownerId: string,
  force = false
): Promise<{ ok: true; record: VerifiedIgnRecord } | { ok: false; error: string }> {
  const res = await getDirectoryStub(env).fetch("https://room.internal/verified-ign", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ign, world, ownerId, verifiedAt: Date.now(), force })
  });
  const data = (await res.json()) as { ok?: boolean; record?: VerifiedIgnRecord; error?: string };
  if (!res.ok || !data.ok || !data.record) {
    return { ok: false, error: data.error ?? "IGN is already verified by another player." };
  }
  return { ok: true, record: data.record };
}

export async function releaseVerifiedIgn(
  env: Env,
  ign: string,
  world: World,
  ownerId: string,
  force = false
): Promise<void> {
  await getDirectoryStub(env)
    .fetch(
      `https://room.internal/verified-ign?ign=${encodeURIComponent(ign)}&world=${encodeURIComponent(world)}&ownerId=${encodeURIComponent(ownerId)}${force ? "&force=1" : ""}`,
      { method: "DELETE" }
    )
    .catch(() => {});
}

export async function startVerifyChallenge(
  env: Env,
  ownerId: string,
  ign: string,
  world: World,
  regenerate = false
): Promise<VerifyChallenge | null> {
  const res = await getDirectoryStub(env).fetch("https://room.internal/verify-challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ownerId, ign, world, regenerate })
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { challenge?: VerifyChallenge | null };
  return data.challenge ?? null;
}

export async function consumeVerifyAttempt(
  env: Env,
  ownerId: string,
  ign: string,
  world: World
): Promise<{ ok: true; challenge: VerifyChallenge } | { ok: false; reason: string }> {
  const res = await getDirectoryStub(env).fetch("https://room.internal/verify-challenge/attempt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ownerId, ign, world })
  });
  const data = (await res.json()) as { ok?: boolean; challenge?: VerifyChallenge; reason?: string };
  if (!res.ok || !data.ok || !data.challenge) {
    return { ok: false, reason: data.reason ?? "expired" };
  }
  return { ok: true, challenge: data.challenge };
}

export async function clearVerifyChallenge(
  env: Env,
  ownerId: string,
  ign: string,
  world: World
): Promise<void> {
  await getDirectoryStub(env)
    .fetch(
      `https://room.internal/verify-challenge?ownerId=${encodeURIComponent(ownerId)}&ign=${encodeURIComponent(ign)}&world=${encodeURIComponent(world)}`,
      { method: "DELETE" }
    )
    .catch(() => {});
}

async function resolveWebIgnOwnership(
  env: Env,
  ign: string,
  world: World,
  verifiedToken?: string | null
): Promise<{ ok: true; verified: boolean } | { ok: false; error: string }> {
  const rec = await lookupVerifiedIgn(env, ign, world);
  if (!rec) return { ok: true, verified: false };
  const tok = await verifyVerifiedIgnToken(verifiedToken, env.DISCORD_BOT_TOKEN);
  if (
    tok &&
    tok.ownerId === rec.ownerId &&
    tok.world === rec.world &&
    tok.ign.toLowerCase() === rec.ign.toLowerCase()
  ) {
    return { ok: true, verified: true };
  }
  return {
    ok: false,
    error: `**${rec.ign}** (${rec.world}) is a ✓ Verified character owned by another player.`
  };
}

export async function upsertDirectoryEntry(
  env: Env,
  state: RoomState,
  code: string,
  doName: string,
  isPublic: boolean
): Promise<void> {
  const entry: DirectoryRoomEntry = {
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
  code: string
): Promise<DirectoryRoomEntry | null> {
  if (!/^[a-z0-9_-]{4,24}$/i.test(code)) return null;
  try {
    const res = await getDirectoryStub(env).fetch(
      `https://room.internal/directory?code=${encodeURIComponent(code)}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { entry?: DirectoryRoomEntry | null };
    return data.entry ?? null;
  } catch {
    return null;
  }
}

export function sanitizeRoomForWeb(state: RoomState): RoomState {
  // Strip internal Discord attachment tracking fields before sending to browsers
  return {
    ...state,
    discordLinked: Boolean(state.discordLinked || (state.source !== "web" && Boolean(state.messageId))),
    lastAttachmentId: null,
    lastAttachmentFilename: null
  };
}

function extractBearerToken(request: Request, url: URL): string | null {
  const auth = request.headers.get("Authorization");
  if (auth && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim() || null;
  }
  return url.searchParams.get("token") || null;
}

function jsonWithCors(
  request: Request,
  data: unknown,
  status = 200
): Response {
  return Response.json(data, {
    status,
    headers: {
      ...corsHeaders(request),
      "Cache-Control": "no-store"
    }
  });
}

export async function handleWebApiRequest(
  request: Request,
  url: URL,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  // 1. Presets metadata
  if (request.method === "GET" && url.pathname === "/api/web/presets") {
    const presets = MAP_PRESETS.map((p) => ({
      slug: p.slug,
      name: p.name,
      shortName: p.shortName,
      aspect: p.aspect,
      spots: p.spots,
      hasImage: Object.hasOwn(MAP_PNG_ASSETS, p.slug)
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
    const result = await lookupClassicRankCharacter(rawIgn, world);
    if (!result.ok) {
      return jsonWithCors(request, { ok: false, reason: result.reason }, 200);
    }
    const ver = await lookupVerifiedIgn(env, result.character.ign, result.character.world);
    return jsonWithCors(request, {
      ok: true,
      character: result.character,
      isVerifiedBySomeone: Boolean(ver),
      verifiedOwnerId: ver ? ver.ownerId : null
    });
  }

  // 3b. Speech-bubble IGN verification endpoints (Web)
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
        tok.ownerId === rec.ownerId &&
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

  if (request.method === "POST" && url.pathname === "/api/web/verify/start") {
    let body: { ownerId?: string; ign?: string; world?: string; regenerate?: boolean };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }
    const rawIgn = String(body.ign ?? "").trim();
    const world: World =
      String(body.world ?? "Windia").toLowerCase() === "zenith" ? "Zenith" : "Windia";
    const ownerId = String(body.ownerId ?? "").trim();
    if (!IGN_RE.test(rawIgn)) {
      return jsonWithCors(request, { ok: false, error: "Enter a valid 2–13 character IGN." }, 400);
    }
    if (!ownerId || !/^[a-z0-9_:-]{4,56}$/i.test(ownerId)) {
      return jsonWithCors(request, { ok: false, error: "Missing session ID." }, 400);
    }
    const lookup = await lookupClassicRankCharacter(rawIgn, world);
    if (!lookup.ok) {
      return jsonWithCors(
        request,
        { ok: false, error: `Could not find ${rawIgn} on ${world} in ClassicRank.` },
        404
      );
    }
    const canonicalIgn = lookup.character.ign;
    const existing = await lookupVerifiedIgn(env, canonicalIgn, world);
    if (existing && existing.ownerId !== ownerId) {
      return jsonWithCors(
        request,
        {
          ok: false,
          error: `${canonicalIgn} (${world}) is already ✓ Verified by another player.`
        },
        409
      );
    }
    const challenge = await startVerifyChallenge(
      env,
      ownerId,
      canonicalIgn,
      world,
      Boolean(body.regenerate)
    );
    if (!challenge) {
      return jsonWithCors(request, { ok: false, error: "Could not start verification challenge." }, 500);
    }
    return jsonWithCors(request, {
      ok: true,
      ign: challenge.ign,
      world: challenge.world,
      code: challenge.code,
      expiresAt: challenge.expiresAt
    });
  }

  if (request.method === "POST" && url.pathname === "/api/web/verify/submit") {
    let body: {
      ownerId?: string;
      ign?: string;
      world?: string;
      imageDataUrl?: string;
      geminiApiKey?: string;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }
    const rawIgn = String(body.ign ?? "").trim();
    const world: World =
      String(body.world ?? "Windia").toLowerCase() === "zenith" ? "Zenith" : "Windia";
    const ownerId = String(body.ownerId ?? "").trim();
    if (!IGN_RE.test(rawIgn) || !ownerId || !/^[a-z0-9_:-]{4,56}$/i.test(ownerId)) {
      return jsonWithCors(request, { ok: false, error: "Invalid verification submission." }, 400);
    }
    const parsedImg = parseBase64DataUrl(String(body.imageDataUrl ?? ""));
    if (!parsedImg) {
      return jsonWithCors(
        request,
        { ok: false, error: "Upload or paste a valid PNG, JPEG, or WebP screenshot (max 4 MB)." },
        400
      );
    }
    const rawUserKey = typeof body.geminiApiKey === "string" ? body.geminiApiKey.trim() : "";
    const effectiveGeminiKey =
      rawUserKey &&
      rawUserKey.length >= 16 &&
      rawUserKey.length <= 200 &&
      /^[\x21-\x7E]+$/.test(rawUserKey)
        ? rawUserKey
        : env.GEMINI_API_KEY;
    if (!effectiveGeminiKey) {
      return jsonWithCors(
        request,
        {
          ok: false,
          code: "NO_API_KEY",
          error: "Add your free Gemini API key in Settings first to verify your IGN screenshot."
        },
        400
      );
    }

    const attempt = await consumeVerifyAttempt(env, ownerId, rawIgn, world);
    if (!attempt.ok) {
      const msg =
        attempt.reason === "too_many_attempts"
          ? "Too many tries on this code. Click New Code to generate a fresh verification code."
          : "Verification code expired or not found. Start verification again for a fresh code.";
      return jsonWithCors(request, { ok: false, error: msg }, attempt.reason === "too_many_attempts" ? 429 : 400);
    }

    const vision = await verifyScreenshotWithGemini(
      parsedImg.bytes,
      parsedImg.mime,
      attempt.challenge.ign,
      attempt.challenge.code,
      effectiveGeminiKey
    );
    if (!vision.ok) {
      return jsonWithCors(
        request,
        {
          ok: false,
          ...(vision.code ? { code: vision.code } : { verified: false }),
          error: vision.reason
        },
        200
      );
    }

    const claimed = await claimVerifiedIgn(env, attempt.challenge.ign, world, ownerId);
    if (!claimed.ok) {
      return jsonWithCors(request, { ok: false, error: claimed.error }, 409);
    }
    await clearVerifyChallenge(env, ownerId, attempt.challenge.ign, world);

    const verifiedToken = await signVerifiedIgnToken(
      {
        ign: claimed.record.ign,
        world: claimed.record.world,
        ownerId: claimed.record.ownerId,
        verifiedAt: claimed.record.verifiedAt,
        exp: Date.now() + VERIFIED_PASS_TTL_MS
      },
      env.DISCORD_BOT_TOKEN
    );

    return jsonWithCors(request, {
      ok: true,
      verified: true,
      ign: claimed.record.ign,
      world: claimed.record.world,
      verifiedAt: claimed.record.verifiedAt,
      verifiedToken
    });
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
    const now = Date.now();
    const resolved = await Promise.all(codes.map((c) => lookupDirectoryEntry(env, c)));
    const rooms = resolved.filter(
      (entry): entry is DirectoryRoomEntry =>
        entry !== null && entry.status === "active" && entry.expiresAt > now
    );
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
        verifiedToken?: string | null;
      };
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }

    const ch = Number(body.ch);
    if (!Number.isInteger(ch) || ch < 1 || ch > 99) {
      return jsonWithCors(request, { ok: false, error: "Channel must be 1–99." }, 400);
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
      return jsonWithCors(request, { ok: false, error: ownership.error }, 403);
    }

    const code = generateRoomCode();
    const doName = `web:${code}`;
    const creatorId =
      body.creator?.id && /^[a-z0-9_-]{4,40}$/i.test(body.creator.id)
        ? body.creator.id
        : `web_${crypto.randomUUID().slice(0, 12)}`;
    const creator: UserRef = {
      id: creatorId,
      name: sanitizeLabel(rawIgn, 16) || "Player",
      avatar: null,
      ign: sanitizeLabel(rawIgn, 16) || "Player",
      maplePhotoUrl: body.creator?.maplePhotoUrl ?? null,
      ...(ownership.verified ? { verified: true } : {})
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
    const roomId = `w_${code}`;

    const stub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));
    const openRes = await stub.fetch("https://room.internal/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "open_web",
        interactionId: `webopen:${code}`,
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
    const openData = (await openRes.json()) as RoomCommandResponse & { state?: RoomState };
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
        userId: creator.id,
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

  const dirEntry = await lookupDirectoryEntry(env, code);
  const rawToken = extractBearerToken(request, url);
  const tokenPayload = await verifyWebToken(rawToken, env.DISCORD_BOT_TOKEN);
  const doName =
    dirEntry?.doName ??
    (tokenPayload && tokenPayload.code === code ? tokenPayload.doName : null) ??
    (!code.startsWith("dc") ? `web:${code}` : null);

  if (!doName) {
    return jsonWithCors(request, { ok: false, error: "Room not found or expired." }, 404);
  }
  const stub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));

  // 6. Real-time WebSocket upgrade
  if (subAction === "ws" && request.method === "GET") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426, headers: corsHeaders(request) });
    }
    return stub.fetch("https://room.internal/ws", {
      headers: request.headers
    });
  }

  // 7. Fetch live room state + caller role
  if (!subAction && request.method === "GET") {
    const stateRes = await stub.fetch("https://room.internal/state");
    if (!stateRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Could not load room." }, 500);
    }
    const { state } = (await stateRes.json()) as { state: RoomState | null };
    if (!state) {
      return jsonWithCors(request, { ok: false, error: "Room not found." }, 404);
    }
    const callerId = tokenPayload && tokenPayload.code === code ? tokenPayload.u : null;
    const isMod = tokenPayload && tokenPayload.code === code ? tokenPayload.m === 1 : false;
    const canManage = callerId ? canManageRoom(state, callerId, isMod) : false;
    return jsonWithCors(request, {
      ok: true,
      code,
      state: sanitizeRoomForWeb(state),
      canManage,
      isMod,
      userId: callerId
    });
  }

  // 8. Mutate room state (Web <-> Discord 2-way synced!)
  if (subAction === "action" && request.method === "POST") {
    let body: {
      action?: string;
      actor?: {
        id?: string;
        ign?: string;
        name?: string;
        maplePhotoUrl?: string | null;
        verifiedToken?: string | null;
      };
      preferredSpots?: number[];
      spotIndex?: number | null;
      targetUserId?: string;
      guest?: { ign?: string; world?: string; maplePhotoUrl?: string | null };
      newCh?: number;
      spots?: PresetSpot[];
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonWithCors(request, { ok: false, error: "Invalid JSON body." }, 400);
    }

    const stateRes = await stub.fetch("https://room.internal/state");
    if (!stateRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Could not load room." }, 500);
    }
    const { state } = (await stateRes.json()) as { state: RoomState | null };
    if (!state || state.status !== "active") {
      return jsonWithCors(request, { ok: false, error: "This map queue is no longer active." }, 404);
    }

    const isWebRoom = state.source === "web";
    const validTok = tokenPayload && tokenPayload.code === code && tokenPayload.r === state.roomId
      ? tokenPayload
      : null;

    // Resolve actor identity:
    // - Discord-synced rooms require a valid signed token for privileged actions; public web join/leave uses actor IGN or token.
    // - Standalone web rooms use signed leaderToken for Leader actions, or browser web_<id> + IGN for player actions.
    let actor: UserRef;
    let isMod = false;
    if (validTok) {
      actor = {
        id: validTok.u,
        name: validTok.name,
        avatar: null,
        ign: validTok.ign ?? validTok.name,
        maplePhotoUrl: validTok.photo ?? null,
        ...(validTok.v === 1 ? { verified: true } : {})
      };
      isMod = validTok.m === 1;
    } else if (isWebRoom) {
      const rawIgn = String(body.actor?.ign ?? body.actor?.name ?? "").trim();
      const rawId = String(body.actor?.id ?? "").trim();
      if (!rawId || !/^[a-z0-9_-]{4,40}$/i.test(rawId)) {
        return jsonWithCors(request, { ok: false, error: "Missing player session." }, 401);
      }
      let isVerified = false;
      if (body.action !== "leave" && body.action !== "set_pref") {
        if (!IGN_RE.test(rawIgn)) {
          return jsonWithCors(
            request,
            { ok: false, error: "Link your MapleStory Classic IGN before joining." },
            400
          );
        }
        const ownership = await resolveWebIgnOwnership(
          env,
          rawIgn,
          state.world,
          body.actor?.verifiedToken
        );
        if (!ownership.ok) {
          return jsonWithCors(request, { ok: false, error: ownership.error }, 403);
        }
        isVerified = ownership.verified;
      }
      actor = {
        id: rawId,
        name: sanitizeLabel(rawIgn || "Player", 16) || "Player",
        avatar: null,
        ign: sanitizeLabel(rawIgn, 16) || null,
        maplePhotoUrl: body.actor?.maplePhotoUrl ?? null,
        ...(isVerified ? { verified: true } : {})
      };
    } else {
      return jsonWithCors(
        request,
        {
          ok: false,
          error: "Open this room using the Open in Web link from Discord to take actions on a Discord-synced board."
        },
        401
      );
    }

    const interactionId = `web:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    let cmd: RoomCommand | null = null;

    switch (body.action) {
      case "adopt_guest":
        if (!actor.verified) {
          return jsonWithCors(
            request,
            { ok: false, error: "Verify your IGN first to claim an in-game guest seat." },
            403
          );
        }
        cmd = {
          type: "adopt_guest",
          interactionId,
          roomId: state.roomId,
          actor
        };
        break;
      case "join":
        cmd = {
          type: "join",
          interactionId,
          roomId: state.roomId,
          actor,
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : undefined
        };
        break;
      case "set_pref":
        cmd = {
          type: "set_pref",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : []
        };
        break;
      case "leave":
        cmd = {
          type: "leave",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id
        };
        break;
      case "fill":
        if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
          return jsonWithCors(request, { ok: false, error: "Invalid spot index." }, 400);
        }
        cmd = {
          type: "fill",
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          targetUserId: body.targetUserId,
          actor,
          isMod
        };
        break;
      case "claim":
        if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
          return jsonWithCors(request, { ok: false, error: "Invalid spot index." }, 400);
        }
        cmd = {
          type: "claim",
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          actor,
          isMod
        };
        break;
      case "seat_move":
        if (
          typeof body.spotIndex !== "number" ||
          !Number.isInteger(body.spotIndex) ||
          !body.targetUserId
        ) {
          return jsonWithCors(request, { ok: false, error: "Invalid move request." }, 400);
        }
        cmd = {
          type: "seat_move",
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          targetUserId: body.targetUserId,
          actorId: actor.id,
          isMod
        };
        break;
      case "add_guest": {
        const rawIgn = String(body.guest?.ign ?? "").trim();
        if (!IGN_RE.test(rawIgn)) {
          return jsonWithCors(
            request,
            { ok: false, error: "IGN must be 2–13 letters or numbers." },
            400
          );
        }
        let photoUrl = body.guest?.maplePhotoUrl ?? null;
        let resolvedIgn = rawIgn;
        if (!photoUrl) {
          const lookup = await lookupClassicRankCharacter(rawIgn, state.world);
          if (lookup.ok) {
            resolvedIgn = lookup.character.ign;
            photoUrl = lookup.character.photoUrl;
          }
        }
        const spotIndex =
          typeof body.spotIndex === "number" && Number.isInteger(body.spotIndex)
            ? body.spotIndex
            : null;
        cmd = {
          type: "add_guest",
          interactionId,
          roomId: state.roomId,
          guest: {
            id: `guest_${resolvedIgn.toLowerCase()}`,
            name: resolvedIgn,
            avatar: null,
            ign: resolvedIgn,
            maplePhotoUrl: photoUrl
          },
          spotIndex,
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : undefined,
          actorId: actor.id,
          isMod
        };
        break;
      }
      case "remove":
        if (!body.targetUserId) {
          return jsonWithCors(request, { ok: false, error: "Missing target user." }, 400);
        }
        cmd = {
          type: "remove",
          interactionId,
          roomId: state.roomId,
          targetUserId: body.targetUserId,
          actorId: actor.id,
          isMod
        };
        break;
      case "pass_leader":
        if (!body.targetUserId) {
          return jsonWithCors(request, { ok: false, error: "Missing target leader." }, 400);
        }
        cmd = {
          type: "pass_leader",
          interactionId,
          roomId: state.roomId,
          targetUserId: body.targetUserId,
          actorId: actor.id,
          isMod
        };
        break;
      case "edit_ch":
        cmd = {
          type: "edit_ch",
          interactionId,
          roomId: state.roomId,
          newCh: Number(body.newCh),
          actorId: actor.id,
          isMod
        };
        break;
      case "edit_spots":
        if (!Array.isArray(body.spots) || body.spots.length === 0) {
          return jsonWithCors(request, { ok: false, error: "Provide 1–8 spots." }, 400);
        }
        cmd = {
          type: "edit_spots",
          interactionId,
          roomId: state.roomId,
          spots: body.spots.map((s, idx) => ({
            label: sanitizeLabel(String(s.label ?? ""), 24) || `Spot ${idx + 1}`,
            x: Math.max(0.05, Math.min(0.95, Number(s.x))),
            y: Math.max(0.05, Math.min(0.95, Number(s.y)))
          })),
          actorId: actor.id,
          isMod
        };
        break;
      case "close":
        cmd = {
          type: "close",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          isMod
        };
        break;
      default:
        return jsonWithCors(request, { ok: false, error: "Unsupported action." }, 400);
    }

    const cmdRes = await stub.fetch("https://room.internal/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cmd)
    });
    if (!cmdRes.ok) {
      return jsonWithCors(request, { ok: false, error: "Room command failed." }, 500);
    }
    const result = (await cmdRes.json()) as RoomCommandResponse & { state?: RoomState };
    const latestState = result.state ?? state;
    if (result.ok && result.state) {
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

    // If a web player just became leader (e.g. room had no leader and they joined), issue them a leader token!
    let nextToken: string | undefined;
    if (isWebRoom && result.ok && latestState.leaderId === actor.id && !validTok) {
      nextToken = await signWebToken(
        {
          code,
          doName,
          r: latestState.roomId,
          u: actor.id,
          name: actor.ign || actor.name,
          ign: actor.ign ?? null,
          photo: actor.maplePhotoUrl ?? null,
          m: 0,
          exp: Date.now() + WEB_TOKEN_TTL_MS
        },
        env.DISCORD_BOT_TOKEN
      );
    }

    return jsonWithCors(
      request,
      {
        ok: result.ok,
        reply: result.reply,
        state: sanitizeRoomForWeb(latestState),
        ...(nextToken ? { leaderToken: nextToken } : {})
      },
      result.ok ? 200 : 400
    );
  }

  return new Response("Not Found", { status: 404, headers: corsHeaders(request) });
}
