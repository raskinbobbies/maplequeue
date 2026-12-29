import { IGN_RE, lookupClassicRankCharacter } from "./classicrank.ts";
import { isGuestUserId, sanitizeLabel } from "./discord-security.ts";
import type { RoomCommand } from "./room-do.ts";
import {
  findVerifiedTwin,
  ignLeaderId,
  isIgnUserId,
  isRoomLeader,
  listKnownPlayers,
  resolveRealRoomUserId,
  sameVerifiedUser,
  withProof
} from "./state.ts";
import { signHmacJsonToken, verifyHmacJsonToken } from "./tokens.ts";
import type { Env, RoomState, UserRef, World } from "./types.ts";
import { isVerifiedOwner, verifyVerifiedIgnToken, type VerifiedIgnRecord } from "./verify.ts";

export const WEB_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const CHECK_TOKEN_TTL_MS = 60 * 60 * 1000;
const PHOTO_PREFIX = "https://classicrank.com/photos/";

const WEB_TOKEN_OPTS = { domain: "maplequeue-web-v1" } as const;
// The signedPrefix keeps check tokens and room tokens from ever validating as each other
const CHECK_TOKEN_OPTS = { domain: "maplequeue-web-v1", signedPrefix: "verify-check:" } as const;

export interface WebRoomTokenPayload {
  code: string;
  doName: string;
  r: string; // roomId
  u: string; // userId
  name: string;
  ign?: string | null;
  photo?: string | null;
  level?: number | null;
  v?: 0 | 1; // verified IGN badge
  m: 0 | 1; // isMod / web leader override
  exp: number;
}

/** Binds one whisper check to the caller that started it; the ClassicRank ref never leaves the server unsigned. */
export interface VerifyCheckTokenPayload {
  ref: string;
  ownerId: string;
  ign: string;
  world: World;
  exp: number;
}

// Positional form of the same claims, so a Discord link button can also carry a handoff token
function compactWebPayload(p: WebRoomTokenPayload): unknown[] {
  const photo = p.photo?.startsWith(PHOTO_PREFIX) ? p.photo.slice(PHOTO_PREFIX.length) : p.photo ?? null;
  const name = p.name === p.ign ? null : p.name;
  return p.level != null
    ? [p.code, p.doName, p.r, p.u, name, p.ign ?? null, photo, p.v ?? 0, p.m, p.exp, p.level]
    : [p.code, p.doName, p.r, p.u, name, p.ign ?? null, photo, p.v ?? 0, p.m, p.exp];
}

function expandWebPayload(raw: unknown): Partial<WebRoomTokenPayload> | null {
  if (!Array.isArray(raw)) return raw as Partial<WebRoomTokenPayload> | null;
  const [code, doName, r, u, name, ign, photo, v, m, exp, level] = raw;
  return {
    code,
    doName,
    r,
    u,
    name: name ?? ign,
    ign,
    photo: typeof photo === "string" && photo.length > 0 && !photo.includes("://") ? PHOTO_PREFIX + photo : photo,
    ...(typeof level === "number" ? { level } : {}),
    v,
    m,
    exp
  };
}

export async function signWebToken(
  payload: WebRoomTokenPayload,
  secret: string,
  compact = false
): Promise<string> {
  return signHmacJsonToken(compact ? compactWebPayload(payload) : payload, secret, WEB_TOKEN_OPTS);
}

export async function verifyWebToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now(),
  { allowExpired = false } = {}
): Promise<WebRoomTokenPayload | null> {
  const raw = await verifyHmacJsonToken(token, secret, WEB_TOKEN_OPTS);
  if (!raw) return null;
  const parsed = expandWebPayload(raw);
  if (
    !parsed ||
    typeof parsed.code !== "string" ||
    typeof parsed.doName !== "string" ||
    typeof parsed.r !== "string" ||
    typeof parsed.u !== "string" ||
    typeof parsed.name !== "string" ||
    typeof parsed.exp !== "number" ||
    (!allowExpired && now > parsed.exp)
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
    ...(typeof parsed.level === "number" ? { level: parsed.level } : {}),
    v: parsed.v === 1 ? 1 : 0,
    m: parsed.m === 1 ? 1 : 0,
    exp: parsed.exp
  };
}

export async function signVerifyCheckToken(payload: VerifyCheckTokenPayload, secret: string): Promise<string> {
  return signHmacJsonToken(payload, secret, CHECK_TOKEN_OPTS);
}

export async function verifyVerifyCheckToken(
  token: string,
  secret: string,
  now = Date.now()
): Promise<VerifyCheckTokenPayload | null> {
  const parsed = (await verifyHmacJsonToken(
    token,
    secret,
    CHECK_TOKEN_OPTS
  )) as Partial<VerifyCheckTokenPayload> | null;
  if (
    typeof parsed?.ref !== "string" ||
    typeof parsed.ownerId !== "string" ||
    typeof parsed.ign !== "string" ||
    (parsed.world !== "Windia" && parsed.world !== "Zenith") ||
    typeof parsed.exp !== "number" ||
    now > parsed.exp
  ) {
    return null;
  }
  return parsed as VerifyCheckTokenPayload;
}

export function getDirectoryStub(env: Env): DurableObjectStub {
  return env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName("global:web_directory"));
}

/** `ok: false` means the read failed, which says nothing about whether the IGN is claimed. */
async function readVerifiedIgn(
  env: Env,
  ign: string,
  world: World
): Promise<{ ok: true; record: VerifiedIgnRecord | null } | { ok: false }> {
  if (!ign) return { ok: true, record: null };
  try {
    const res = await getDirectoryStub(env).fetch(
      `https://room.internal/verified-ign?ign=${encodeURIComponent(ign)}&world=${encodeURIComponent(world)}`
    );
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as { record?: VerifiedIgnRecord | null };
    return { ok: true, record: data.record ?? null };
  } catch {
    return { ok: false };
  }
}

export async function lookupVerifiedIgn(
  env: Env,
  ign: string,
  world: World
): Promise<VerifiedIgnRecord | null> {
  const read = await readVerifiedIgn(env, ign, world);
  return read.ok ? read.record : null;
}

/** `undefined` means the read failed; `null` means the IGN is confirmed unclaimed. */
export type IgnLookup = (ign: string, world: World) => Promise<VerifiedIgnRecord | null | undefined>;

/**
 * One successful ownership read per character per request; a failed one is retried by the next
 * caller. Never shared between requests, so it cannot go stale.
 */
export function createIgnLookup(env: Env): IgnLookup {
  const reads = new Map<string, Promise<VerifiedIgnRecord | null | undefined>>();
  return (ign, world) => {
    const key = `${world}:${ign.trim().toLowerCase()}`;
    let read = reads.get(key);
    if (!read) {
      read = readVerifiedIgn(env, ign, world).then((res) => {
        if (res.ok) return res.record;
        reads.delete(key);
        return undefined;
      });
      reads.set(key, read);
    }
    return read;
  };
}

/** Starts a pass's ownership read before the room's world is known, so it can run beside `/state`. */
export async function prefetchPassOwnership(
  env: Env,
  lookupIgn: IgnLookup,
  verifiedToken: string | null | undefined
): Promise<void> {
  const tok = await verifyVerifiedIgnToken(verifiedToken, env.DISCORD_BOT_TOKEN);
  if (tok) await lookupIgn(tok.ign, tok.world);
}

export async function claimVerifiedIgn(
  env: Env,
  ign: string,
  world: World,
  ownerId: string,
  options: { force?: boolean; requireOwnerId?: string } = {}
): Promise<{ ok: true; record: VerifiedIgnRecord } | { ok: false; error: string; status: number }> {
  const res = await getDirectoryStub(env).fetch("https://room.internal/verified-ign", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ign, world, ownerId, verifiedAt: Date.now(), ...options })
  });
  const data = (await res.json()) as { ok?: boolean; record?: VerifiedIgnRecord; error?: string };
  if (!res.ok || !data.ok || !data.record) {
    return { ok: false, error: data.error ?? "IGN is already verified by another player.", status: res.status };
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

export async function releaseAllVerifiedIgnsForOwner(
  env: Env,
  ownerId: string
): Promise<void> {
  if (!ownerId) return;
  const res = await getDirectoryStub(env).fetch(
    `https://room.internal/verified-ign?ownerId=${encodeURIComponent(ownerId)}&all=1`,
    { method: "DELETE" }
  );
  if (!res.ok) {
    throw new Error(`Verified IGN release failed: ${res.status}`);
  }
}

export type LeaderTarget = { targetUserId: string } | { targetUser: UserRef } | { error: string };

/** Browser session IDs. Case-sensitive, so no other spelling slips past the `web_` checks. */
export function isWebUserId(id: unknown): id is string {
  return typeof id === "string" && /^web_[A-Za-z0-9_-]{2,48}$/.test(id);
}

/** Web verification owners are `web:<browser id>`; that browser ID is the room user ID. */
export function ownerIdForUser(userId: string): string {
  return userId.startsWith("web_") ? `web:${userId}` : `discord:${userId}`;
}

/**
 * Turns a picked player or a typed IGN into a `pass_leader` target, re-checking ownership live.
 * A typed IGN must exist on ClassicRank and goes to its verified owner; unproven, it only goes to
 * the one player in the room using it, else an `ign_*` placeholder.
 */
export async function resolveLeaderTarget(
  env: Env,
  state: RoomState,
  input: { userId: string } | { ign: string },
  lookupIgn: IgnLookup = createIgnLookup(env)
): Promise<LeaderTarget> {
  const known = listKnownPlayers(state);
  const isPlaceholder = (u: UserRef): boolean => isGuestUserId(u.id) || isIgnUserId(u.id);
  let canonical: string;
  let photo: string | null;
  if ("userId" in input) {
    const userId = resolveRealRoomUserId(state, input.userId);
    const match = known.find((u) => u.id === userId);
    if (!match) return { targetUserId: userId };
    if (!isPlaceholder(match)) {
      if (!match.ign) return { targetUserId: userId };
      const rec = await lookupIgn(match.ign, state.world);
      return {
        targetUser: withProof(match, state.world, isVerifiedOwner(rec, ownerIdForUser(userId)))
      };
    }
    canonical = match.ign || match.name;
    photo = match.maplePhotoUrl ?? null;
  } else {
    const seen = known.find((u) => u.ign?.toLowerCase() === input.ign.toLowerCase());
    const lookup = await lookupClassicRankCharacter(input.ign, state.world, fetch, env.CLASSICRANK_API_KEY);
    if (!lookup.ok && (lookup.reason === "not_found" || lookup.reason === "invalid_ign")) {
      return { error: `Character "${input.ign}" was not found in ${state.world} on ClassicRank.` };
    }
    canonical = lookup.ok ? lookup.character.ign : seen?.ign || input.ign;
    photo = seen?.maplePhotoUrl ?? (lookup.ok ? lookup.character.photoUrl : null);
  }

  const rec = await lookupIgn(canonical, state.world);
  const lower = canonical.toLowerCase();
  const roomUsers = [
    ...state.spots.flatMap((s) => (s.occupant ? [s.occupant] : [])),
    ...state.spots.flatMap((s) => (s.pendingOffer ? [s.pendingOffer.user] : [])),
    ...state.queue.map((q) => q.user)
  ];
  let id: string | undefined;
  if (rec) {
    const discordOwner = (rec.ownerIds ?? [rec.ownerId]).find((o) => o.startsWith("discord:"));
    id = discordOwner
      ? discordOwner.slice("discord:".length)
      : // A browser playing another character must not receive the role as that character
        known.find(
          (u) =>
            u.id.startsWith("web_") &&
            isVerifiedOwner(rec, ownerIdForUser(u.id)) &&
            roomUsers.every((r) => r.id !== u.id || r.ign?.toLowerCase() === lower) &&
            u.ign?.toLowerCase() === lower
        )?.id;
  } else if ("ign" in input) {
    const inRoom = roomUsers.filter((u) => (u.ign || u.name).toLowerCase() === lower);
    const real = new Map(inRoom.filter((u) => !isPlaceholder(u)).map((u) => [u.id, u]));
    const [only] = real.values();
    // A guest of the same name, a second match or another world's account is too ambiguous
    if (
      real.size === 1 &&
      !inRoom.some((u) => isGuestUserId(u.id)) &&
      (!only!.world || only!.world === state.world)
    ) {
      id = only!.id;
    }
  }
  const base = id ? known.find((u) => u.id === id) : undefined;
  const target: UserRef = {
    id: id ?? ignLeaderId(canonical),
    name: base?.name ?? canonical,
    avatar: base?.avatar ?? null,
    ign: canonical,
    maplePhotoUrl: photo ?? base?.maplePhotoUrl ?? null,
    ...(base?.level != null ? { level: base.level } : {})
  };
  return { targetUser: withProof(target, state.world, Boolean(rec)) };
}

/** The IGN this token still owns in this world, checked live; null when displaced or revoked. */
export async function resolveLiveVerifiedIgn(
  env: Env,
  world: World,
  verifiedToken: string | null | undefined,
  lookupIgn: IgnLookup
): Promise<string | null> {
  const tok = await verifyVerifiedIgnToken(verifiedToken, env.DISCORD_BOT_TOKEN);
  if (!tok || tok.world !== world) return null;
  const rec = await lookupIgn(tok.ign, world);
  return rec && isVerifiedOwner(rec, tok.ownerId) && rec.world === world ? rec.ign : null;
}

/**
 * A Leader who proves their IGN after creating the room becomes recognisable on other devices.
 * Returns true when the upgrade was sent to the room.
 */
export async function persistLateLeaderProof(
  stub: DurableObjectStub,
  state: RoomState,
  actor: UserRef,
  liveIgn: string | null
): Promise<boolean> {
  const leader = state.leader;
  const ign = liveIgn?.toLowerCase();
  if (
    !ign ||
    actor.id !== state.leaderId ||
    leader?.verifiedWorld ||
    actor.ign?.toLowerCase() !== ign ||
    (leader?.ign ?? actor.ign).toLowerCase() !== ign
  ) {
    return false;
  }
  const res = await stub.fetch("https://room.internal/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "refresh_user",
      interactionId: `web:${Date.now()}:${crypto.randomUUID().slice(0, 8)}:verified`,
      roomId: state.roomId,
      // A web session carries no Discord avatar or name, so keep the ones already on the board
      actor: {
        ...actor,
        name: leader?.name ?? actor.name,
        avatar: leader?.avatar ?? actor.avatar ?? null,
        maplePhotoUrl: leader?.maplePhotoUrl ?? actor.maplePhotoUrl ?? null,
        verified: true,
        verifiedWorld: state.world
      }
    } satisfies RoomCommand)
  });
  return res.ok;
}

export async function resolveWebIgnOwnership(
  env: Env,
  ign: string,
  world: World,
  verifiedToken?: string | null,
  lookupIgn: IgnLookup = createIgnLookup(env)
): Promise<{ ok: true; verified: boolean } | { ok: false; status: 403 | 503; error: string }> {
  const rec = await lookupIgn(ign, world);
  // A failed read must not let another browser take a verified name
  if (rec === undefined) {
    return { ok: false, status: 503, error: "Could not verify IGN ownership right now. Please try again." };
  }
  if (!rec) return { ok: true, verified: false };
  const tok = await verifyVerifiedIgnToken(verifiedToken, env.DISCORD_BOT_TOKEN);
  if (
    tok &&
    isVerifiedOwner(rec, tok.ownerId) &&
    tok.world === rec.world &&
    tok.ign.toLowerCase() === rec.ign.toLowerCase()
  ) {
    return { ok: true, verified: true };
  }
  return {
    ok: false,
    status: 403,
    error: `**${rec.ign}** (${rec.world}) is a ✓ Verified character owned by another player.`
  };
}

export interface WebActionActorInput {
  action?: string;
  actor?: {
    id?: string;
    ign?: string;
    name?: string;
    maplePhotoUrl?: string | null;
    level?: number | null;
    verifiedToken?: string | null;
  };
}

export type ResolvedWebActor =
  | {
      ok: true;
      actor: UserRef;
      authActor: UserRef;
      isMod: boolean;
      reissueToken: boolean;
      canEstablishSession: boolean;
      liveIgn: string | null;
    }
  | {
      ok: false;
      status: number;
      body: Record<string, unknown>;
    };

// Self-service actions always need a room session; a proven Leader IGN only unlocks management
const SESSION_ONLY = ["join", "leave", "set_pref", "claim", "claim_leader", "adopt_guest"];

/**
 * Resolves actor identity for `POST /api/web/rooms/:code/action`:
 * - All privileged and existing-session actions REQUIRE an HMAC-signed room token (`validTok`).
 * - Only room entry (`join` / `adopt_guest` / unseated `claim_leader`) may establish a new web
 *   session without a prior token, and can NEVER claim an ID already belonging to any participant
 *   or leader in the room.
 */
export async function resolveWebActionActor(params: {
  delegated?: boolean;
  env: Env;
  state: RoomState;
  code: string;
  body: WebActionActorInput;
  rawToken: string | null;
  tokenPayload: WebRoomTokenPayload | null;
  validTok: WebRoomTokenPayload | null;
  verifiedToken: string | null;
  lookupIgn: IgnLookup;
}): Promise<ResolvedWebActor> {
  const { env, state, code, body, rawToken, tokenPayload, validTok, verifiedToken, lookupIgn } = params;
  const liveIgn = await resolveLiveVerifiedIgn(env, state.world, verifiedToken, lookupIgn);
  const liveClaim = liveIgn
    ? { ign: liveIgn, verified: true, verifiedWorld: state.world }
    : null;

  let actor: UserRef;
  let isMod = false;
  let reissueToken = false;
  const isCover = body.action === "request_cover";
  const canEstablishSession =
    body.action === "join" ||
    body.action === "adopt_guest" ||
    (body.action === "claim_leader" && Boolean(body.actor?.id || !liveClaim));

  // Joining on an expired Discord link would seat the same person again, without their ID or Mod flag
  if ((canEstablishSession || isCover) && !tokenPayload) {
    const stale = await verifyWebToken(rawToken, env.DISCORD_BOT_TOKEN, Date.now(), { allowExpired: true });
    if (stale && stale.code === code && stale.r === state.roomId && !stale.u.startsWith("web_")) {
      return {
        ok: false,
        status: 401,
        body: {
          ok: false,
          error: "Your Discord link has expired. Click Open in Web on the Discord board for a fresh link."
        }
      };
    }
  }

  if (validTok) {
    isMod = validTok.m === 1;
    const submittedIgn = String(body.actor?.ign ?? body.actor?.name ?? "").trim();
    const isWebIdentityRefresh =
      canEstablishSession &&
      validTok.u.startsWith("web_") &&
      Boolean(submittedIgn);
    if (isWebIdentityRefresh) {
      if (!IGN_RE.test(submittedIgn)) {
        return {
          ok: false,
          status: 400,
          body: { ok: false, error: "Link your MapleStory Classic IGN before joining." }
        };
      }
      // Without a pass, a verified session keeping its IGN is checked against its own ownership
      const stillOwns =
        validTok.v === 1 &&
        !verifiedToken &&
        submittedIgn.toLowerCase() === (validTok.ign ?? validTok.name).toLowerCase() &&
        isVerifiedOwner(
          await lookupIgn(submittedIgn, state.world),
          ownerIdForUser(validTok.u)
        );
      const ownership = stillOwns
        ? ({ ok: true, verified: true } as const)
        : await resolveWebIgnOwnership(env, submittedIgn, state.world, verifiedToken, lookupIgn);
      if (!ownership.ok) {
        return {
          ok: false,
          status: ownership.status,
          body: { ok: false, error: ownership.error }
        };
      }
      const nextIgn = sanitizeLabel(submittedIgn, 16) || "Player";
      const nextPhoto =
        body.actor?.maplePhotoUrl !== undefined
          ? body.actor.maplePhotoUrl ?? null
          : validTok.photo ?? null;
      const nextLevel =
        typeof body.actor?.level === "number"
          ? body.actor.level
          : validTok.level ?? null;
      actor = {
        id: validTok.u,
        name: nextIgn,
        avatar: null,
        ign: nextIgn,
        maplePhotoUrl: nextPhoto,
        ...(nextLevel != null ? { level: nextLevel } : {}),
        ...(ownership.verified ? { verified: true, verifiedWorld: state.world } : {})
      };
      reissueToken = true;
    } else {
      actor = {
        id: validTok.u,
        name: validTok.name,
        avatar: null,
        ign: validTok.ign ?? validTok.name,
        maplePhotoUrl: validTok.photo ?? null,
        ...(validTok.level != null ? { level: validTok.level } : {})
      };
    }
    // `v` only records proof at issue time, so it is honoured only while ownership still holds
    if (
      validTok.v === 1 &&
      !actor.verified &&
      actor.ign &&
      isVerifiedOwner(await lookupIgn(actor.ign, state.world), ownerIdForUser(actor.id))
    ) {
      actor = { ...actor, verified: true, verifiedWorld: state.world };
    }
  } else if (params.delegated) {
    // An operational grant does not sign the holder in as a room participant.
    actor = { id: `web_${crypto.randomUUID()}`, name: "Manager", avatar: null };
  } else if (canEstablishSession || isCover) {
    const rawIgn = String(body.actor?.ign ?? body.actor?.name ?? "").trim();
    const rawId: unknown = body.actor?.id;
    if (!rawId) {
      return { ok: false, status: 401, body: { ok: false, error: "Missing player session." } };
    }
    if (!isWebUserId(rawId)) {
      return { ok: false, status: 400, body: { ok: false, error: "Invalid player session." } };
    }
    // Cover only needs an attributed ping. Never treat an unsigned browser ID
    // as a participant or issue a session for it, even if it matches the Leader.
    const actorId = isCover ? `web_${crypto.randomUUID()}` : rawId;
    const existingIds = new Set<string>();
    if (state.leaderId) existingIds.add(state.leaderId);
    if (state.pendingLeaderClaim) existingIds.add(state.pendingLeaderClaim.requester.id);
    for (const s of state.spots) {
      if (s.occupant) existingIds.add(s.occupant.id);
      if (s.pendingOffer) existingIds.add(s.pendingOffer.user.id);
    }
    for (const q of state.queue) existingIds.add(q.user.id);
    if (existingIds.has(actorId)) {
      return {
        ok: false,
        status: 401,
        body: { ok: false, error: "A signed room session token is required for this player." }
      };
    }
    if (!IGN_RE.test(rawIgn)) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, error: "Link your MapleStory Classic IGN before joining." }
      };
    }
    const ownership = await resolveWebIgnOwnership(
      env,
      rawIgn,
      state.world,
      verifiedToken,
      lookupIgn
    );
    if (!ownership.ok) {
      return { ok: false, status: ownership.status, body: { ok: false, error: ownership.error } };
    }
    actor = {
      id: actorId,
      name: sanitizeLabel(rawIgn, 16) || "Player",
      avatar: null,
      ign: sanitizeLabel(rawIgn, 16) || null,
      maplePhotoUrl: body.actor?.maplePhotoUrl ?? null,
      ...(typeof body.actor?.level === "number" ? { level: body.actor.level } : {}),
      ...(ownership.verified ? { verified: true, verifiedWorld: state.world } : {})
    };
  } else if (
    liveClaim &&
    ((!SESSION_ONLY.includes(body.action ?? "") && isRoomLeader(state, { id: "", ...liveClaim })) ||
      // A verified participant on another device can leave or manage a leadership request
      (((body.action === "leave" || body.action === "claim_leader" || body.action === "cancel_leader_claim") &&
        findVerifiedTwin(state, { id: "", ...liveClaim })) ||
        (body.action === "cancel_leader_claim" &&
          sameVerifiedUser(state.pendingLeaderClaim?.requester, { id: "", ...liveClaim }, state.world))))
  ) {
    actor = {
      id: `web_${crypto.randomUUID().slice(0, 12)}`,
      name: liveClaim.ign,
      avatar: null,
      ...liveClaim
    };
  } else {
    return {
      ok: false,
      status: verifiedToken ? 403 : 401,
      body: {
        ok: false,
        canManage: false,
        error:
          state.source === "discord"
            ? "A signed room session is required for this action. Join the queue or click Open in Web on Discord."
            : "A signed room session is required for this action. Join the queue or reopen with your leader session."
      }
    };
  }

  // Stored entries only gain a verified world from a live check of their own IGN
  if (liveClaim && actor.ign?.toLowerCase() === liveClaim.ign.toLowerCase()) {
    actor = { ...actor, verified: true, verifiedWorld: state.world };
  }
  const authActor: UserRef = liveClaim ? { ...actor, ...liveClaim } : actor;

  return {
    ok: true,
    actor,
    authActor,
    isMod,
    reissueToken,
    canEstablishSession,
    liveIgn
  };
}
