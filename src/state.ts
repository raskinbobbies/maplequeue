import type {
  PresetSpot,
  QueueEntry,
  RoomState,
  Spot,
  SpotHistoryReason,
  UserRef,
  World
} from "./types.ts";
import {
  LEADER_CLAIM_COOLDOWN_MS,
  LEADER_CLAIM_TTL_MS,
  MAX_CHANNEL,
  MAX_ETA_MINUTES,
  MAX_QUEUE,
  MAX_RECENT_PLAYERS,
  MAX_SPOT_HISTORY,
  MAX_SPOTS,
  MAX_VISUAL_QUEUE,
  MAX_VISUAL_SPOT_WAITERS,
  OFFER_TTL_MS,
  CLOSED_ROOM_PURGE_MS,
  ROOM_TTL_MS
} from "./types.ts";
import { isGuestUserId, sanitizeLabel, sanitizeNote, validateAvatarHash } from "./discord-security.ts";
import { isAllowedClassicRankPhotoUrl } from "./classicrank.ts";

export interface MutationResult {
  ok: true;
  state: RoomState;
  visualChanged: boolean;
  reply: string;
  promoted?: { user: UserRef; spotIndex: number; spotLabel: string; offerExpiresAt?: number };
}

export interface MutationError {
  ok: false;
  error: string;
}

export type StateOutcome = MutationResult | MutationError;

export interface CreateRoomInput {
  roomId: string;
  guildId: string;
  channelId: string;
  mapSlug: string;
  mapName: string;
  shortName: string;
  ch: number;
  world: World;
  spots: PresetSpot[];
  creator: UserRef;
  now: number;
  status?: "opening" | "active";
}

function normalizeLevel(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return n >= 1 && n <= 300 ? n : null;
}

/** Cleans a user for one room; proof from the other world carries no badge or privilege there. */
function normalizeUser(user: UserRef, world: World): UserRef {
  const proven = user.verified === true && user.verifiedWorld === world;
  const ign = user.ign ? sanitizeLabel(user.ign, 16) || null : null;
  const maplePhotoUrl = isAllowedClassicRankPhotoUrl(user.maplePhotoUrl)
    ? user.maplePhotoUrl
    : null;
  const level = normalizeLevel(user.level);
  return {
    id: user.id,
    name: sanitizeLabel(user.name, 32) || "Player",
    avatar: validateAvatarHash(user.avatar),
    ...(ign ? { ign } : {}),
    ...(maplePhotoUrl ? { maplePhotoUrl } : {}),
    ...(level != null ? { level } : {}),
    ...(proven ? { verified: true, verifiedWorld: world } : {}),
    ...(user.world ? { world: user.world } : {})
  };
}

function cloneState(state: RoomState): RoomState {
  return {
    ...state,
    ...(state.leader ? { leader: { ...state.leader } } : {}),
    ...(state.pendingLeaderClaim
      ? {
          pendingLeaderClaim: {
            ...state.pendingLeaderClaim,
            requester: { ...state.pendingLeaderClaim.requester }
          }
        }
      : {}),
    ...(state.recentPlayers ? { recentPlayers: state.recentPlayers.map((u) => ({ ...u })) } : {}),
    spots: state.spots.map((s) => ({
      ...s,
      occupant: s.occupant ? { ...s.occupant } : null,
      pendingOffer: s.pendingOffer
        ? {
            ...s.pendingOffer,
            user: { ...s.pendingOffer.user },
            ...(s.pendingOffer.trainMinutes ? { trainMinutes: s.pendingOffer.trainMinutes } : {})
          }
        : null
    })),
    queue: state.queue.map((q) => ({
      ...q,
      user: { ...q.user },
      ...(q.preferredSpots && q.preferredSpots.length > 0
        ? { preferredSpots: [...q.preferredSpots] }
        : {}),
      ...(q.trainMinutes ? { trainMinutes: q.trainMinutes } : {})
    })),
    ...(state.spotHistory ? { spotHistory: state.spotHistory.map((e) => ({ ...e })) } : {})
  };
}

/** Call before the occupant leaves the spot; `state` must already be a clone. */
function recordSpotStint(
  state: RoomState,
  spot: Spot,
  endedAt: number,
  reason: SpotHistoryReason
): void {
  const occupant = spot.occupant;
  if (!occupant) return;
  const startedAt = Math.min(spot.spotSeatedAt ?? spot.seatedAt ?? endedAt, endedAt);
  state.spotHistory = [
    ...(state.spotHistory ?? []),
    {
      ign: occupant.ign || occupant.name,
      maplePhotoUrl: occupant.maplePhotoUrl ?? null,
      ...(occupant.verified ? { verified: true } : {}),
      spotIndex: spot.index,
      spotLabel: spot.label,
      startedAt,
      endedAt,
      reason
    }
  ].slice(-MAX_SPOT_HISTORY);
}

/** Closing keeps the occupants in the snapshot but ends their stints. */
function endAllStints(state: RoomState, now: number): void {
  for (const spot of state.spots) {
    recordSpotStint(state, spot, now, "closed");
    spot.spotSeatedAt = null;
    spot.leavingAt = null;
  }
}

export function normalizeTrainMinutes(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === 0) return null;
  if (Number.isInteger(raw) && raw >= 1 && raw <= MAX_ETA_MINUTES) return raw;
  return null;
}

export function formatTrainDuration(minutes: number): string {
  const total = Math.max(1, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours === 0) return `~${mins}m`;
  return mins === 0 ? `~${hours}h` : `~${hours}h ${mins}m`;
}

export function normalizePreferredSpots(
  raw: number[] | undefined,
  spotCount: number
): number[] {
  if (!Array.isArray(raw) || raw.length === 0 || spotCount <= 0) return [];
  const unique = new Set<number>();
  for (const val of raw) {
    if (Number.isInteger(val) && val >= 0 && val < spotCount) {
      unique.add(val);
    }
  }
  if (unique.size === 0 || unique.size >= spotCount) return [];
  return Array.from(unique).sort((a, b) => a - b);
}

function formatSpotPrefList(indices: number[], spots: RoomState["spots"]): string {
  if (indices.length === 0) return "**Any spot**";
  return indices
    .map((idx) => `**${idx + 1} · ${spots[idx]?.label ?? `Spot ${idx + 1}`}**`)
    .join(", ");
}

export type LeaveScope = "all" | "seat" | "queue" | "offer";

export const NO_OTHER_SPOTS_ERROR = "There are no other platforms to queue for.";
export const OWN_SPOT_ONLY_ERROR = "Pick at least one other platform besides your current spot.";

/** A seated waiter's list never holds their own platform, so "Any" is spelled out as every other one. */
function queuePrefsFor(
  state: RoomState,
  userId: string,
  raw: number[] | undefined
): { prefs: number[]; anyOther: boolean } | MutationError {
  const count = state.spots.length;
  const seated = state.spots.find((s) => s.occupant?.id === userId);
  if (!seated) return { prefs: normalizePreferredSpots(raw, count), anyOther: false };
  if (count <= 1) return { ok: false, error: NO_OTHER_SPOTS_ERROR };
  const picked = [...new Set(Array.isArray(raw) ? raw : [])].filter(
    (i) => Number.isInteger(i) && i >= 0 && i < count
  );
  const wanted = picked.length > 0 ? picked : state.spots.map((s) => s.index);
  const prefs = wanted.filter((i) => i !== seated.index).sort((a, b) => a - b);
  return prefs.length > 0
    ? { prefs, anyOther: picked.length === 0 }
    : { ok: false, error: OWN_SPOT_ONLY_ERROR };
}

function formatQueuePrefs(state: RoomState, prefs: number[], anyOther: boolean): string {
  return anyOther ? "**Any other spot**" : formatSpotPrefList(prefs, state.spots);
}

/** "Any other spot" from someone who has lost their seat is just "Any". */
function releaseUnseatedWaiters(state: RoomState): void {
  for (const entry of state.queue) {
    if (!entry.anyOtherSpot || state.spots.some((s) => s.occupant?.id === entry.user.id)) continue;
    delete entry.anyOtherSpot;
    delete entry.preferredSpots;
  }
}

/** A player who lands on a platform they were waiting for is done waiting. */
function dropLandedWaiter(state: RoomState, userId: string, spotIndex: number): number | null {
  const qIdx = state.queue.findIndex((q) => q.user.id === userId);
  if (qIdx === -1) return null;
  const entry = state.queue[qIdx]!;
  const prefs = entry.preferredSpots ?? [];
  if (prefs.length === 0 || prefs.includes(spotIndex)) {
    state.queue.splice(qIdx, 1);
    return entry.trainMinutes ?? null;
  }
  return null;
}

/** A replaced occupant may still be waiting for, or offered, another platform. */
function displacedText(state: RoomState, user: UserRef): string {
  return findRoomUser(state, user.id)
    ? `${formatUserMention(user)} gave up that spot.`
    : `${formatUserMention(user)} left the party.`;
}

function bumpRevision(state: RoomState, now: number, visualChanged: boolean): RoomState {
  releaseUnseatedWaiters(state);
  syncLeader(state);
  state.revision += 1;
  if (visualChanged) state.visualRevision += 1;
  state.updatedAt = now;
  state.expiresAt = now + ROOM_TTL_MS;
  return state;
}

export interface RankedWaiter {
  /** 1-based position in the whole FIFO queue. */
  rank: number;
  entry: QueueEntry;
}

/** Who the board image shows: Any-Spot waiters in the dock, targeted waiters on their spots. */
export function selectVisibleWaiters(state: RoomState): {
  dock: RankedWaiter[];
  dockOverflow: number;
  spotWaiters: RankedWaiter[][];
} {
  const any: RankedWaiter[] = [];
  const spotWaiters: RankedWaiter[][] = state.spots.map(() => []);
  state.queue.forEach((entry, i) => {
    const waiter = { rank: i + 1, entry };
    const prefs = entry.preferredSpots ?? [];
    if (prefs.length === 0) any.push(waiter);
    else for (const idx of prefs) spotWaiters[idx]?.push(waiter);
  });
  const dock = any.slice(0, MAX_VISUAL_QUEUE);
  return { dock, dockOverflow: any.length - dock.length, spotWaiters };
}

function visibleQueueSignature(state: RoomState): string {
  const { dock, dockOverflow, spotWaiters } = selectVisibleWaiters(state);
  const key = ({ rank, entry: { user } }: RankedWaiter) =>
    [rank, user.id, user.avatar, user.maplePhotoUrl, user.ign, user.name, Boolean(user.verified)].join(":");
  return JSON.stringify([
    dock.map(key),
    dockOverflow,
    spotWaiters.map((list) => [list.slice(0, MAX_VISUAL_SPOT_WAITERS).map(key), list.length])
  ]);
}

/** A bare user ID, or a server-resolved actor whose `verified` flag was live-checked. */
export type LeaderActor = string | Pick<UserRef, "id" | "ign" | "verified" | "verifiedWorld" | "world">;

export function actorUserId(actor: LeaderActor): string {
  return typeof actor === "string" ? actor : actor.id;
}

/** Replaces whatever proof a user carries; `proven` must come from a live ownership check. */
export function withProof(user: UserRef, world: World, proven: boolean): UserRef {
  const { verified: _verified, verifiedWorld: _verifiedWorld, ...plain } = user;
  return proven ? { ...plain, verified: true, verifiedWorld: world } : plain;
}

/** Placeholder ID for a Leader known only by IGN (typed, or an in-game guest). */
export function ignLeaderId(ign: string): string {
  return `ign_${ign.toLowerCase()}`;
}

export function isIgnUserId(userId?: string | null): boolean {
  return typeof userId === "string" && userId.startsWith("ign_");
}

function playerKey(user: UserRef): string {
  return (user.ign || user.name).toLowerCase();
}

/** Whether this listed player is the Leader, including a guest or newcomer matching an `ign_*` Leader. */
export function isLeaderPlayer(state: RoomState, user: UserRef): boolean {
  if (!state.leaderId) return false;
  if (user.id === state.leaderId) return true;
  if (!isIgnUserId(state.leaderId) || ignLeaderId(user.ign || user.name) !== state.leaderId) {
    return false;
  }
  // A guest was added by name; anyone else needs the standing that also grants management
  return (isGuestUserId(user.id) && !state.leader?.verified) || isRoomLeader(state, user);
}

/**
 * Discord accounts outrank browser sessions, which outrank IGN placeholders. Anyone can type any
 * name into a browser, so only a verified session may displace an unverified Discord account.
 */
function identityRank(user: UserRef): number {
  const verified = user.verified ? 1 : 0;
  if (isGuestUserId(user.id) || isIgnUserId(user.id)) return verified;
  return (user.id.startsWith("web_") ? 2 : 3) + verified * 2;
}

/** Moves a player to the front of the map's recent IGNs, never downgrading what is known. */
function recordRecentPlayer(state: RoomState, user: UserRef): void {
  const list = state.recentPlayers ?? [];
  const key = playerKey(user);
  const matches = (u: UserRef): boolean => u.id === user.id || playerKey(u) === key;
  let entry: UserRef = { ...user };
  for (const old of list.filter((u) => playerKey(u) === key)) {
    const photo = entry.maplePhotoUrl ?? old.maplePhotoUrl ?? null;
    const level = entry.level ?? old.level ?? null;
    // The same ID keeps the incoming proof, so a revoked badge never comes back
    if (old.id !== entry.id && identityRank(old) > identityRank(entry)) entry = { ...old };
    if (photo) entry.maplePhotoUrl = photo;
    if (level != null) entry.level = level;
  }
  // Dropping by ID too keeps select values unique after a player changes IGN
  const recent = [entry, ...list.filter((u) => !matches(u))];
  while (recent.length > MAX_RECENT_PLAYERS) {
    // People still in the room are listed there anyway, so departed players are kept first
    let evict = recent.length - 1;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (findRoomUser(state, recent[i]!.id)) {
        evict = i;
        break;
      }
    }
    recent.splice(evict, 1);
  }
  state.recentPlayers = recent;
}

function forgetRecentPlayer(state: RoomState, userId: string): void {
  state.recentPlayers = (state.recentPlayers ?? []).filter((u) => u.id !== userId);
}

/**
 * Leadership is independent of seats and the queue. A verified Leader is also recognised on
 * another device when the actor has proven the same IGN in this room's world.
 */
export function isRoomLeader(state: RoomState, actorOrId: LeaderActor): boolean {
  if (!state.leaderId) return false;
  if (state.leaderId === actorUserId(actorOrId)) return true;
  if (typeof actorOrId === "string") return false;
  const leader = state.leader;
  // An unproven `ign_*` Leader is only recognised for a Discord member's guild-linked IGN
  // (`world` is never set on Web actors); proven IGNs fall through to the check below
  if (
    isIgnUserId(state.leaderId) &&
    !leader?.verified &&
    leader?.ign &&
    actorOrId.ign?.toLowerCase() === leader.ign.toLowerCase()
  ) {
    if (actorOrId.verified === true && actorOrId.verifiedWorld === state.world) return true;
    return (
      actorOrId.world === state.world &&
      !actorOrId.id.startsWith("web_") &&
      !isGuestUserId(actorOrId.id)
    );
  }
  return Boolean(
    leader?.verified === true &&
      leader.ign &&
      leader.verifiedWorld === state.world &&
      actorOrId.verified === true &&
      actorOrId.ign &&
      actorOrId.verifiedWorld === state.world &&
      leader.ign.toLowerCase() === actorOrId.ign.toLowerCase()
  );
}

export function canManageRoom(state: RoomState, actor: LeaderActor, isMod: boolean): boolean {
  return isMod || isRoomLeader(state, actor);
}

function findRoomUser(state: RoomState, userId: string): UserRef | null {
  return (
    state.spots.find((s) => s.occupant?.id === userId)?.occupant ??
    state.spots.find((s) => s.pendingOffer?.user.id === userId)?.pendingOffer?.user ??
    state.queue.find((q) => q.user.id === userId)?.user ??
    null
  );
}

/** Everyone this map knows about: the room, the Leader and recent IGNs. */
export function listKnownPlayers(state: RoomState): UserRef[] {
  return [
    ...state.spots.flatMap((s) => (s.occupant ? [s.occupant] : [])),
    ...state.spots.flatMap((s) => (s.pendingOffer ? [s.pendingOffer.user] : [])),
    ...state.queue.map((q) => q.user),
    ...(state.leaderId && state.leader ? [state.leader] : []),
    ...(state.recentPlayers ?? [])
  ];
}

/** Refreshes `state.leader` from the Leader's live entry, or keeps the last snapshot. */
export function syncLeader(state: RoomState): void {
  if (!state.leaderId) {
    state.leader = null;
    return;
  }
  const prev = state.leader?.id === state.leaderId ? state.leader : null;
  const current = findRoomUser(state, state.leaderId);
  if (!current) {
    state.leader = prev ?? { id: state.leaderId, name: state.leaderName || "Leader", avatar: null };
    return;
  }
  const next: UserRef = { ...current };
  // A session without a fresh live check must not strip the world from an already proven IGN
  if (next.verified && !next.verifiedWorld && prev?.verifiedWorld && prev.ign === next.ign) {
    next.verifiedWorld = prev.verifiedWorld;
  }
  state.leader = next;
  state.leaderName = next.ign || next.name;
}

/** The entry this verified character already holds under another device's ID. */
export function sameVerifiedUser(
  a: UserRef | null | undefined,
  b: LeaderActor,
  world: World
): boolean {
  if (!a || typeof b === "string" || !a.ign || !b.ign) return false;
  return Boolean(
    a.verified &&
      a.verifiedWorld === world &&
      b.verified === true &&
      b.verifiedWorld === world &&
      a.ign.toLowerCase() === b.ign.toLowerCase()
  );
}

export function findVerifiedTwin(state: RoomState, actor: LeaderActor): UserRef | null {
  if (typeof actor === "string" || !actor.ign) return null;
  if (actor.verified !== true || actor.verifiedWorld !== state.world) return null;
  const ign = actor.ign.toLowerCase();
  const same = (u: UserRef | null | undefined): boolean =>
    Boolean(
      u &&
        u.id !== actor.id &&
        u.verified &&
        u.verifiedWorld === state.world &&
        u.ign?.toLowerCase() === ign
    );
  return (
    state.spots.find((s) => same(s.occupant))?.occupant ??
    state.spots.find((s) => same(s.pendingOffer?.user))?.pendingOffer?.user ??
    state.queue.find((q) => same(q.user))?.user ??
    null
  );
}

function formatUserMention(user: { id: string; name?: string; ign?: string | null }): string {
  // Only Discord IDs can be mentioned
  if (isGuestUserId(user.id) || isIgnUserId(user.id) || user.id.startsWith("web_")) {
    const label = user.ign || user.name || user.id.replace(/^(guest|ign|web)_/, "");
    return `**${label}**`;
  }
  return `<@${user.id}>`;
}

function setLeader(state: RoomState, user: UserRef): void {
  state.leaderId = user.id;
  state.leaderName = user.ign || user.name;
  state.leader = { ...user };
}

function ensureLeaderWhenSeated(state: RoomState, user: UserRef): void {
  if (!state.leaderId && !isGuestUserId(user.id)) setLeader(state, user);
}

/**
 * Consonants only, so the in-game chat filter never censors a shared code; no l, which looks like 1.
 * Older codes hold vowels and digits, so validators must keep accepting them.
 */
const ROOM_CODE_ALPHABET = "bcdfghjkmnpqrstvwxyz";
/** How many codes a new room tries before giving up. */
export const ROOM_CODE_ATTEMPTS = 5;

function randomLetters(length: number): string {
  // Bytes past the last full run of the alphabet would favor its first letters
  const limit = 256 - (256 % ROOM_CODE_ALPHABET.length);
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length - out.length))) {
      if (b < limit) out += ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length];
    }
  }
  return out;
}

/** 6 letters. Never "dc...", which the web API reads as a Discord board. */
export function generateWebRoomCode(): string {
  let code = randomLetters(6);
  while (code.startsWith("dc")) code = randomLetters(6);
  return code;
}

/** Pass 8 letters for a code too long to repeat by chance, when it cannot be claimed. */
export function generateDiscordRoomCode(letters = 4): string {
  return `dc${randomLetters(letters)}`;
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

/** A Discord channel's object outlives its rooms, so a code only opens the room it was issued for. */
export function isStaleDiscordCode(state: RoomState, code: string): boolean {
  if (state.source === "web") return false;
  return (state.webCode || buildDiscordWebRoomCode(state.guildId, state.channelId)) !== code;
}

export function generatePublicSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function generateOpaqueAlias(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return `p_${out}`;
}

export function ensureRoomAliases(state: RoomState): boolean {
  let changed = false;
  if (!state.publicAliases || typeof state.publicAliases !== "object") {
    state.publicAliases = {};
    changed = true;
  }
  const aliases = state.publicAliases;
  const used = new Set(Object.values(aliases));
  const ensureOne = (id?: string | null): void => {
    if (!id || isGuestUserId(id) || aliases[id]) return;
    let candidate = generateOpaqueAlias();
    while (used.has(candidate)) candidate = generateOpaqueAlias();
    aliases[id] = candidate;
    used.add(candidate);
    changed = true;
  };
  ensureOne(state.leaderId);
  ensureOne(state.leader?.id);
  ensureOne(state.pendingLeaderClaim?.requester.id);
  for (const u of state.recentPlayers ?? []) ensureOne(u.id);
  for (const s of state.spots) {
    ensureOne(s.occupant?.id);
    ensureOne(s.pendingOffer?.user.id);
  }
  for (const q of state.queue) {
    ensureOne(q.user.id);
  }
  return changed;
}

export function opaqueRoomUserId(state: RoomState, userId: string): string {
  if (!userId || isGuestUserId(userId)) return userId;
  const existing = state.publicAliases?.[userId];
  if (existing) return existing;
  if (!state.publicAliases) state.publicAliases = {};
  const used = new Set(Object.values(state.publicAliases));
  let candidate = generateOpaqueAlias();
  while (used.has(candidate)) candidate = generateOpaqueAlias();
  state.publicAliases[userId] = candidate;
  return candidate;
}

export function resolveRealRoomUserId(state: RoomState, rawTargetId: string): string {
  if (!rawTargetId || isGuestUserId(rawTargetId)) return rawTargetId;
  const aliases = state.publicAliases;
  if (aliases) {
    for (const [realId, alias] of Object.entries(aliases)) {
      if (alias === rawTargetId) return realId;
    }
  }
  return rawTargetId;
}

function sanitizeWebUser(state: RoomState, user: UserRef): UserRef {
  const level = normalizeLevel(user.level);
  return {
    id: opaqueRoomUserId(state, user.id),
    name: user.ign || user.name,
    avatar: null,
    ...(user.ign ? { ign: user.ign } : {}),
    ...(user.maplePhotoUrl ? { maplePhotoUrl: user.maplePhotoUrl } : {}),
    ...(level != null ? { level } : {}),
    ...(user.verified ? { verified: true } : {})
  };
}

export function serializeRoomForWeb(state: RoomState): RoomState {
  ensureRoomAliases(state);
  const discordLinked = Boolean(
    state.discordLinked || (state.source !== "web" && Boolean(state.messageId))
  );
  return {
    roomId: state.roomId,
    guildId: "",
    channelId: "",
    messageId: null,
    source: state.source === "web" ? "web" : "discord",
    webCode: state.webCode ?? null,
    discordLinked,
    mapSlug: state.mapSlug,
    mapName: state.mapName,
    shortName: state.shortName,
    ch: state.ch,
    world: state.world,
    leaderId: state.leaderId ? opaqueRoomUserId(state, state.leaderId) : null,
    leaderName: state.leaderName ?? null,
    leader: state.leaderId && state.leader ? sanitizeWebUser(state, state.leader) : null,
    // IDs are aliased above, so the client is told when the Leader is only a typed IGN
    leaderIsIgnPlaceholder: isIgnUserId(state.leaderId),
    pendingLeaderClaim: state.pendingLeaderClaim
      ? {
          requester: sanitizeWebUser(state, state.pendingLeaderClaim.requester),
          requestedAt: state.pendingLeaderClaim.requestedAt,
          expiresAt: state.pendingLeaderClaim.expiresAt
        }
      : null,
    leaderClaimCooldownUntil: state.leaderClaimCooldownUntil ?? null,
    recentPlayers: (state.recentPlayers ?? []).map((u) => sanitizeWebUser(state, u)),
    spots: state.spots.map((s) => ({
      index: s.index,
      label: s.label,
      x: s.x,
      y: s.y,
      note: s.note ?? null,
      occupant: s.occupant ? sanitizeWebUser(state, s.occupant) : null,
      seatedAt: s.seatedAt,
      leavingAt: s.leavingAt ?? null,
      pendingOffer: s.pendingOffer
        ? {
            user: sanitizeWebUser(state, s.pendingOffer.user),
            offeredAt: s.pendingOffer.offeredAt,
            expiresAt: s.pendingOffer.expiresAt,
            ...(s.pendingOffer.trainMinutes ? { trainMinutes: s.pendingOffer.trainMinutes } : {})
          }
        : null
    })),
    queue: state.queue.map((q) => ({
      user: sanitizeWebUser(state, q.user),
      joinedAt: q.joinedAt,
      ...(q.preferredSpots && q.preferredSpots.length > 0
        ? { preferredSpots: [...q.preferredSpots] }
        : {}),
      ...(q.anyOtherSpot ? { anyOtherSpot: true } : {}),
      ...(q.trainMinutes ? { trainMinutes: q.trainMinutes } : {})
    })),
    spotHistory: (state.spotHistory ?? []).map((e) => ({
      ign: e.ign,
      maplePhotoUrl: isAllowedClassicRankPhotoUrl(e.maplePhotoUrl) ? e.maplePhotoUrl : null,
      ...(e.verified ? { verified: true } : {}),
      spotIndex: e.spotIndex,
      spotLabel: e.spotLabel,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      reason: e.reason
    })),
    status: state.status,
    revision: state.revision,
    visualRevision: state.visualRevision,
    lastAttachmentId: null,
    lastAttachmentFilename: null,
    lastRenderedVisualRevision: 0,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt
  };
}

export function createRoom(input: CreateRoomInput): RoomState {
  const spots = input.spots.slice(0, MAX_SPOTS);
  if (spots.length === 0) {
    throw new Error("At least one platform is required");
  }
  const creator = normalizeUser(input.creator, input.world);
  return {
    roomId: input.roomId,
    guildId: input.guildId,
    channelId: input.channelId,
    messageId: null,
    publicSalt: generatePublicSalt(),
    mapSlug: input.mapSlug,
    mapName: sanitizeLabel(input.mapName, 56) || "Custom Map",
    shortName: sanitizeLabel(input.shortName, 16) || "Map",
    ch: Math.max(1, Math.min(MAX_CHANNEL, Math.trunc(input.ch))),
    world: input.world,
    leaderId: creator.id,
    leaderName: creator.ign || creator.name,
    leader: { ...creator },
    pendingLeaderClaim: null,
    leaderClaimCooldownUntil: null,
    recentPlayers: [{ ...creator }],
    spots: spots.map((s, idx) => ({
      index: idx,
      label: sanitizeLabel(s.label, 24) || `Spot ${idx + 1}`,
      x: s.x,
      y: s.y,
      note: sanitizeNote(s.note),
      occupant: null,
      seatedAt: null,
      spotSeatedAt: null,
      leavingAt: null,
      pendingOffer: null
    })),
    queue: [],
    status: input.status ?? "active",
    revision: 1,
    visualRevision: 1,
    lastAttachmentId: null,
    lastAttachmentFilename: null,
    lastRenderedVisualRevision: 0,
    createdAt: input.now,
    updatedAt: input.now,
    expiresAt: input.now + ROOM_TTL_MS
  };
}

export function expirePendingOffers(state: RoomState, now: number): RoomState | null {
  if (state.status !== "active") return null;
  let expiredAny = false;
  for (const spot of state.spots) {
    if (spot.pendingOffer && now >= spot.pendingOffer.expiresAt) {
      expiredAny = true;
      break;
    }
  }
  if (!expiredAny) return null;
  const next = cloneState(state);
  for (const spot of next.spots) {
    if (spot.pendingOffer && now >= spot.pendingOffer.expiresAt) {
      const expiredUserId = spot.pendingOffer.user.id;
      spot.pendingOffer = null;
      dropAbsentClaim(next, expiredUserId);
    }
  }
  bumpRevision(next, now, true);
  return next;
}

export function joinQueue(
  state: RoomState,
  rawUser: UserRef,
  now: number,
  preferredSpots?: number[],
  trainMinutes?: number | null
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const user = normalizeUser(rawUser, state.world);
  const seated = state.spots.find((s) => s.occupant?.id === user.id);
  if (seated) {
    const seatedIgn = seated.occupant!.ign;
    // One ID must not stand on a spot as one character and wait as another
    if (seatedIgn && user.ign && seatedIgn.toLowerCase() !== user.ign.toLowerCase()) {
      return {
        ok: false,
        error: `You're seated as **${seatedIgn}**; leave your spot first to switch characters.`
      };
    }
    if (state.spots.length <= 1) return { ok: false, error: NO_OTHER_SPOTS_ERROR };
  }
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === user.id);
  if (offered) {
    return {
      ok: false,
      error: `You already have an active offer for **${offered.index + 1} · ${offered.label}** — click **✓ Claim Spot** on the board!`
    };
  }
  const qIdx = state.queue.findIndex((q) => q.user.id === user.id);
  if (qIdx !== -1) {
    return { ok: false, error: `You are already **#${qIdx + 1}** in the waitlist.` };
  }
  // One verified character holds one place, whichever device it came from
  const twin = findVerifiedTwin(state, user);
  if (twin) {
    const held = state.spots.find(
      (s) => s.occupant?.id === twin.id || s.pendingOffer?.user.id === twin.id
    );
    const rank = state.queue.findIndex((q) => q.user.id === twin.id) + 1;
    return {
      ok: false,
      error: held
        ? `You are already on **${held.index + 1} · ${held.label}** from another device.`
        : `You are already #${rank} in the waitlist from another device.`
    };
  }

  const adopted = adoptGuestSeat(state, rawUser, now);
  if (adopted) {
    return adopted;
  }

  const next = cloneState(state);
  if (next.queue.length >= MAX_QUEUE) {
    return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
  }

  const wanted = queuePrefsFor(next, user.id, preferredSpots);
  if (!("prefs" in wanted)) return wanted;
  const prefs = wanted.prefs;
  const train = normalizeTrainMinutes(trainMinutes);
  const beforeVis = visibleQueueSignature(next);
  next.queue.push({
    user,
    joinedAt: now,
    ...(prefs.length > 0 ? { preferredSpots: prefs } : {}),
    ...(wanted.anyOther ? { anyOtherSpot: true } : {}),
    ...(train !== null ? { trainMinutes: train } : {})
  });
  if (
    !next.leaderId &&
    !next.spots.some((s) => s.occupant !== null && !isGuestUserId(s.occupant.id)) &&
    !isGuestUserId(user.id)
  ) {
    setLeader(next, user);
  }
  recordRecentPlayer(next, user);
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  const trainNote = train !== null ? ` · ${formatTrainDuration(train)}` : "";
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Joined waitlist at **#${next.queue.length}** (${formatQueuePrefs(next, prefs, wanted.anyOther)}${trainNote}). The Party Leader will bump you when a spot opens.`
  };
}

export function adoptGuestSeat(
  state: RoomState,
  rawActor: UserRef,
  now: number
): MutationResult | null {
  if (state.status !== "active") return null;
  const actor = normalizeUser(rawActor, state.world);
  if (!actor.verified || actor.verifiedWorld !== state.world || !actor.ign || isGuestUserId(actor.id)) {
    return null;
  }
  if (findVerifiedTwin(state, actor)) return null;
  if (
    state.spots.some((s) => s.occupant?.id === actor.id || s.pendingOffer?.user.id === actor.id) ||
    state.queue.some((q) => q.user.id === actor.id)
  ) {
    return null;
  }
  const ignLower = actor.ign.toLowerCase();
  const matchesGuest = (u: UserRef | null | undefined): boolean =>
    Boolean(u && isGuestUserId(u.id) && (u.ign || u.name).toLowerCase() === ignLower);

  const next = cloneState(state);
  let adoptedSeat: Spot | null = null;
  let adoptedOffer: Spot | null = null;
  let adoptedQueue = false;
  let adoptedUser: UserRef | null = null;
  const adoptRef = (guest: UserRef): UserRef => {
    const level = actor.level ?? guest.level ?? null;
    const merged: UserRef = {
      ...actor,
      maplePhotoUrl: actor.maplePhotoUrl ?? guest.maplePhotoUrl ?? null,
      ...(level != null ? { level } : {})
    };
    adoptedUser = merged;
    return merged;
  };

  // Atomically migrate all matching guest references (seat, offer, queue) so one character never holds two IDs
  for (const spot of next.spots) {
    if (matchesGuest(spot.occupant)) {
      spot.occupant = adoptRef(spot.occupant!);
      adoptedSeat ??= spot;
    }
    if (spot.pendingOffer && matchesGuest(spot.pendingOffer.user)) {
      spot.pendingOffer.user = adoptRef(spot.pendingOffer.user);
      adoptedOffer ??= spot;
    }
  }
  for (const entry of next.queue) {
    if (matchesGuest(entry.user)) {
      entry.user = adoptRef(entry.user);
      adoptedQueue = true;
    }
  }

  if (!adoptedUser) return null;
  if (adoptedSeat && !next.leaderId) {
    setLeader(next, actor);
  } else if (adoptedQueue && !adoptedOffer && !next.leaderId && !next.spots.some((s) => s.occupant !== null)) {
    setLeader(next, actor);
  }
  recordRecentPlayer(next, adoptedUser);
  bumpRevision(next, now, true);

  if (adoptedSeat) {
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Linked your verified IGN **${actor.ign}** to **${adoptedSeat.index + 1} · ${adoptedSeat.label}**.`
    };
  }
  if (adoptedOffer) {
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Linked your verified IGN **${actor.ign}** to your active offer on **${adoptedOffer.index + 1} · ${adoptedOffer.label}**.`
    };
  }
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Linked your verified IGN **${actor.ign}** to your queue spot.`
  };
}

export function updateQueuePreference(
  state: RoomState,
  userId: string,
  preferredSpots: number[] | undefined,
  now: number,
  trainMinutes?: number | null
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const qIdx = state.queue.findIndex((q) => q.user.id === userId);
  if (qIdx === -1) {
    // If the Leader offered this player a spot while the train-time selector was open, save trainMinutes on the offer
    if (preferredSpots === undefined && trainMinutes !== undefined) {
      const offerIdx = state.spots.findIndex(
        (s) => s.pendingOffer?.user.id === userId && now < s.pendingOffer.expiresAt
      );
      if (offerIdx !== -1) {
        const next = cloneState(state);
        const offer = next.spots[offerIdx]!.pendingOffer!;
        const prevTrain = offer.trainMinutes ?? null;
        const nextTrain = normalizeTrainMinutes(trainMinutes);
        if (nextTrain !== prevTrain) {
          if (nextTrain !== null) offer.trainMinutes = nextTrain;
          else delete offer.trainMinutes;
          bumpRevision(next, now, false);
        }
        return {
          ok: true,
          state: next,
          visualChanged: false,
          reply:
            nextTrain !== null
              ? `Saved your planned training time (**${formatTrainDuration(nextTrain)}**) for your pending spot offer.`
              : "Cleared your planned training time for your pending spot offer."
        };
      }
    }
    return { ok: false, error: "You are not currently in the waitlist." };
  }
  const next = cloneState(state);
  const entry = next.queue[qIdx]!;
  let prefsChanged = false;
  let nextPrefs = entry.preferredSpots ?? [];
  let nextAnyOther = Boolean(entry.anyOtherSpot);
  if (preferredSpots !== undefined) {
    const wanted = queuePrefsFor(next, userId, preferredSpots);
    if (!("prefs" in wanted)) return wanted;
    nextPrefs = wanted.prefs;
    nextAnyOther = wanted.anyOther;
    const prevKey = (entry.preferredSpots ?? []).join(",");
    const nextKey = nextPrefs.join(",");
    prefsChanged = prevKey !== nextKey || Boolean(entry.anyOtherSpot) !== nextAnyOther;
  }
  const prevTrain = entry.trainMinutes ?? null;
  const nextTrain = trainMinutes === undefined ? prevTrain : normalizeTrainMinutes(trainMinutes);
  const trainChanged = trainMinutes !== undefined && nextTrain !== prevTrain;

  if (!prefsChanged && !trainChanged) {
    if (preferredSpots === undefined && trainMinutes !== undefined) {
      return {
        ok: true,
        state: next,
        visualChanged: false,
        reply:
          nextTrain !== null
            ? `Your planned training time is already set to **${formatTrainDuration(nextTrain)}**.`
            : "Your planned training time is already unset."
      };
    }
    return {
      ok: true,
      state: next,
      visualChanged: false,
      reply: `Your waitlist preference is already set to ${formatQueuePrefs(next, nextPrefs, nextAnyOther)}.`
    };
  }
  const beforeVis = visibleQueueSignature(state);
  if (prefsChanged) {
    if (nextPrefs.length > 0) {
      entry.preferredSpots = nextPrefs;
    } else {
      delete entry.preferredSpots;
    }
    if (nextAnyOther) entry.anyOtherSpot = true;
    else delete entry.anyOtherSpot;
  }
  if (trainChanged) {
    if (nextTrain !== null) entry.trainMinutes = nextTrain;
    else delete entry.trainMinutes;
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  if (!prefsChanged && trainChanged) {
    return {
      ok: true,
      state: next,
      visualChanged,
      reply:
        nextTrain !== null
          ? `Updated your planned training time to **${formatTrainDuration(nextTrain)}** (still **#${qIdx + 1}** in queue).`
          : `Cleared your planned training time (still **#${qIdx + 1}** in queue).`
    };
  }
  const trainNote = trainChanged
    ? nextTrain !== null
      ? ` · ${formatTrainDuration(nextTrain)}`
      : " · training time cleared"
    : "";
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Updated your waitlist spot preference to ${formatQueuePrefs(next, nextPrefs, nextAnyOther)}${trainNote} (still **#${qIdx + 1}** in queue).`
  };
}

export function reorderQueue(
  state: RoomState,
  targetUserId: string,
  anchorUserId: string,
  position: "before" | "after",
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can reorder the waitlist." };
  }
  if (!targetUserId || !anchorUserId || targetUserId === anchorUserId) {
    return { ok: false, error: "Pick a different waitlisted player to reorder around." };
  }
  const fromIdx = state.queue.findIndex((q) => q.user.id === targetUserId);
  const anchorIdx = state.queue.findIndex((q) => q.user.id === anchorUserId);
  if (fromIdx === -1 || anchorIdx === -1) {
    return { ok: false, error: "That player is no longer in the waitlist." };
  }
  const next = cloneState(state);
  const beforeVis = visibleQueueSignature(state);
  const [moved] = next.queue.splice(fromIdx, 1);
  if (!moved) return { ok: false, error: "That player is no longer in the waitlist." };
  const destAnchor = next.queue.findIndex((q) => q.user.id === anchorUserId);
  const insertAt = position === "after" ? destAnchor + 1 : destAnchor;
  next.queue.splice(insertAt, 0, moved);
  if (insertAt === fromIdx) {
    return {
      ok: true,
      state: next,
      visualChanged: false,
      reply: `${formatUserMention(moved.user)} is already **#${fromIdx + 1}** in the waitlist.`
    };
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Moved ${formatUserMention(moved.user)} to **#${insertAt + 1}** in the waitlist.`
  };
}

export function offerSpot(
  state: RoomState,
  spotIndex: number,
  actorId: LeaderActor,
  isMod: boolean,
  now: number,
  targetUserId?: string,
  allowOccupied = false
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can bump players into spots." };
  }
  const spot = state.spots[spotIndex];
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  // An open-spot "Offer #1" click refuses an already-occupied spot so double-clicks never pre-offer by mistake;
  // explicit targetUserId or occupied-spot "Offer Next" (allowOccupied) lines #1 up behind the occupant.
  if (spot.occupant && !targetUserId && !allowOccupied) {
    return { ok: false, error: `**${spot.index + 1} · ${spot.label}** is already taken.` };
  }
  if (spot.pendingOffer && now < spot.pendingOffer.expiresAt) {
    return {
      ok: false,
      error: `**${spot.index + 1} · ${spot.label}** is already offered to ${formatUserMention(spot.pendingOffer.user)}.`
    };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  if (next.queue.length === 0) {
    return { ok: false, error: "Waitlist is empty — no one to offer this spot to." };
  }

  const holder = nextSpot.occupant?.id;
  if (targetUserId && holder === targetUserId) {
    return { ok: false, error: `That player is already on **${nextSpot.index + 1} · ${nextSpot.label}**.` };
  }
  const qIdx = targetUserId
    ? next.queue.findIndex((q) => q.user.id === targetUserId)
    : next.queue.findIndex(
        (q) =>
          q.user.id !== holder &&
          (!q.preferredSpots || q.preferredSpots.length === 0 || q.preferredSpots.includes(spotIndex))
      );
  if (qIdx === -1) {
    return {
      ok: false,
      error: targetUserId
        ? "That player is no longer in the waitlist."
        : `No one in the waitlist is queued for **${nextSpot.index + 1} · ${nextSpot.label}** — use **Manage Players** to seat someone manually.`
    };
  }

  const [entry] = next.queue.splice(qIdx, 1);
  if (!entry) return { ok: false, error: "Waitlist is empty." };

  // Non-Discord in-game guests cannot click Discord's Claim button, so seat them immediately without a Discord ping.
  // On an occupied spot they get an offer instead, which the Leader claims for them once the player has left.
  if (
    isGuestUserId(entry.user.id) &&
    !nextSpot.occupant &&
    !next.spots.some((s) => s.occupant?.id === entry.user.id)
  ) {
    nextSpot.pendingOffer = null;
    nextSpot.occupant = entry.user;
    nextSpot.seatedAt = now;
    nextSpot.spotSeatedAt = now;
    nextSpot.leavingAt = entry.trainMinutes ? now + entry.trainMinutes * 60_000 : null;
    recordRecentPlayer(next, entry.user);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Seated ${formatUserMention(entry.user)} (in-game) on **${nextSpot.index + 1} · ${nextSpot.label}** — whisper/invite them in-game!`
    };
  }

  const expiresAt = now + OFFER_TTL_MS;
  nextSpot.pendingOffer = {
    user: entry.user,
    offeredAt: now,
    expiresAt,
    ...(entry.trainMinutes ? { trainMinutes: entry.trainMinutes } : {})
  };
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Offered **${nextSpot.index + 1} · ${nextSpot.label}** to ${formatUserMention(entry.user)} (5 min to claim).${
      isGuestUserId(entry.user.id) ? " They're in-game only — click **✓ Claim Spot** for them." : ""
    }`,
    promoted: {
      user: entry.user,
      spotIndex: nextSpot.index,
      spotLabel: `${nextSpot.index + 1} · ${nextSpot.label}`,
      offerExpiresAt: expiresAt
    }
  };
}

export function claimSpot(
  state: RoomState,
  spotIndex: number,
  rawActor: UserRef,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const spot = state.spots[spotIndex];
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  const offer = spot.pendingOffer;
  if (!offer) {
    return {
      ok: false,
      error: spot.occupant
        ? `**${spot.index + 1} · ${spot.label}** is already occupied.`
        : `No active spot offer on **${spot.index + 1} · ${spot.label}**.`
    };
  }
  if (now >= offer.expiresAt) {
    return { ok: false, error: "That spot offer has expired." };
  }

  const actor = normalizeUser(rawActor, state.world);
  const isOfferedUser = offer.user.id === actor.id;
  if (!isOfferedUser && !canManageRoom(state, actor, isMod)) {
    return {
      ok: false,
      error: `This spot is reserved for ${formatUserMention(offer.user)} to claim.`
    };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  // The claimer was just checked live, so proof stored on the offer is not carried over
  const claimant = isOfferedUser ? actor : offer.user;
  // A seated claimant moves over; a pre-offer someone else holds on their old spot stays
  const oldSpot = next.spots.find((s) => s.index !== spotIndex && s.occupant?.id === claimant.id);
  const carriedSeatedAt = oldSpot?.seatedAt ?? null;
  const carriedLeavingAt = oldSpot?.leavingAt ?? null;
  if (oldSpot) {
    recordSpotStint(next, oldSpot, now, "moved");
    oldSpot.occupant = null;
    oldSpot.seatedAt = null;
    oldSpot.spotSeatedAt = null;
    oldSpot.leavingAt = null;
  }
  // A pre-offered player takes over from whoever is still seated
  const displaced = nextSpot.occupant;
  recordSpotStint(next, nextSpot, now, "replaced");
  nextSpot.occupant = null;
  // Another device may have taken this character's verified place since the offer was made
  const seatedUser = findVerifiedTwin(next, claimant)
    ? withProof(claimant, state.world, false)
    : claimant;
  nextSpot.pendingOffer = null;
  nextSpot.occupant = seatedUser;
  nextSpot.seatedAt = carriedSeatedAt ?? now;
  nextSpot.spotSeatedAt = now;
  nextSpot.leavingAt = carriedLeavingAt ?? (offer.trainMinutes ? now + offer.trainMinutes * 60_000 : null);
  dropLandedWaiter(next, seatedUser.id, spotIndex);
  ensureLeaderWhenSeated(next, seatedUser);
  // Same as a replacement in seatOrMoveUser: a Leader keeps the role
  if (displaced) {
    recordRecentPlayer(next, displaced);
    dropAbsentClaim(next, displaced.id);
  }
  recordRecentPlayer(next, seatedUser);
  bumpRevision(next, now, true);
  const reply = isOfferedUser
    ? `Claimed **${nextSpot.index + 1} · ${nextSpot.label}**! Good luck grinding.`
    : `Seated ${formatUserMention(seatedUser)} on **${nextSpot.index + 1} · ${nextSpot.label}**.`;
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: displaced ? `${reply} ${displacedText(next, displaced)}` : reply
  };
}

export function seatOrMoveUser(
  state: RoomState,
  targetUserId: string,
  targetSpotIndex: number,
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can move or assign players." };
  }
  const targetSpot = state.spots[targetSpotIndex];
  if (!targetSpot) return { ok: false, error: "That platform no longer exists." };

  const next = cloneState(state);
  const dest = next.spots[targetSpotIndex]!;

  // Case 1: Target is currently seated -> move or swap spots
  const fromSpot = next.spots.find((s) => s.occupant?.id === targetUserId);
  if (fromSpot) {
    if (fromSpot.index === dest.index) {
      return { ok: false, error: `That player is already on **${dest.index + 1} · ${dest.label}**.` };
    }
    if (dest.pendingOffer && dest.pendingOffer.user.id !== targetUserId && now < dest.pendingOffer.expiresAt) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** has a pending offer for ${formatUserMention(dest.pendingOffer.user)}. Remove it first.`
      };
    }
    const displaced = dest.occupant;
    // A swap would seat the other player on a spot that is promised to someone else
    if (
      displaced &&
      fromSpot.pendingOffer &&
      fromSpot.pendingOffer.user.id !== displaced.id &&
      now < fromSpot.pendingOffer.expiresAt
    ) {
      return {
        ok: false,
        error: `**${fromSpot.index + 1} · ${fromSpot.label}** has a pending offer for ${formatUserMention(fromSpot.pendingOffer.user)}. Remove it first.`
      };
    }
    const displacedSeatedAt = dest.seatedAt;
    const displacedLeavingAt = dest.leavingAt ?? null;
    const destOfferPlanned =
      dest.pendingOffer?.user.id === targetUserId ? (dest.pendingOffer.trainMinutes ?? null) : null;
    const displacedOfferPlanned =
      displaced && fromSpot.pendingOffer?.user.id === displaced.id
        ? (fromSpot.pendingOffer.trainMinutes ?? null)
        : null;
    const reason = displaced ? "swapped" : "moved";
    recordSpotStint(next, fromSpot, now, reason);
    recordSpotStint(next, dest, now, reason);
    dest.spotSeatedAt = now;
    fromSpot.spotSeatedAt = displaced ? now : null;
    dest.occupant = fromSpot.occupant;
    dest.seatedAt = fromSpot.seatedAt;
    dest.leavingAt = fromSpot.leavingAt ?? null;
    dest.pendingOffer = null;
    fromSpot.occupant = displaced;
    fromSpot.seatedAt = displacedSeatedAt;
    fromSpot.leavingAt = displacedLeavingAt;
    const destPlanned = dropLandedWaiter(next, targetUserId, dest.index) ?? destOfferPlanned;
    if (dest.leavingAt == null && destPlanned) {
      dest.leavingAt = now + destPlanned * 60_000;
    }
    if (displaced) {
      // The swap partner may have been offered the very spot they now stand on
      if (fromSpot.pendingOffer?.user.id === displaced.id) fromSpot.pendingOffer = null;
      const displacedPlanned = dropLandedWaiter(next, displaced.id, fromSpot.index) ?? displacedOfferPlanned;
      if (fromSpot.leavingAt == null && displacedPlanned) {
        fromSpot.leavingAt = now + displacedPlanned * 60_000;
      }
      recordRecentPlayer(next, displaced);
    }
    recordRecentPlayer(next, dest.occupant!);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: displaced
        ? `Swapped ${formatUserMention(dest.occupant!)} (**${dest.index + 1} · ${dest.label}**) and ${formatUserMention(displaced)} (**${fromSpot.index + 1} · ${fromSpot.label}**).`
        : `Moved ${formatUserMention(dest.occupant!)} to **${dest.index + 1} · ${dest.label}**.`
    };
  }

  const offerRow = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  const targetUser = offerRow?.pendingOffer?.user ?? next.queue[qIdx]?.user;
  if (!targetUser) return { ok: false, error: "That player is no longer in this room." };
  if (dest.index !== offerRow?.index && dest.pendingOffer && now < dest.pendingOffer.expiresAt) {
    return {
      ok: false,
      error: `**${dest.index + 1} · ${dest.label}** already has a pending offer for ${formatUserMention(dest.pendingOffer.user)}.`
    };
  }

  // Case 2: Target holds an offer or is waitlisted -> seat directly (skip claim)
  const plannedMinutes = offerRow?.pendingOffer?.trainMinutes ?? next.queue[qIdx]?.trainMinutes ?? null;
  if (offerRow) offerRow.pendingOffer = null;
  if (qIdx !== -1) next.queue.splice(qIdx, 1);
  const displaced = dest.occupant;
  recordSpotStint(next, dest, now, "replaced");
  dest.pendingOffer = null;
  dest.occupant = targetUser;
  dest.seatedAt = now;
  dest.spotSeatedAt = now;
  dest.leavingAt = plannedMinutes ? now + plannedMinutes * 60_000 : null;
  ensureLeaderWhenSeated(next, targetUser);
  // A replaced occupant leaves the party; a Leader keeps the role, as on leaving
  if (displaced) {
    recordRecentPlayer(next, displaced);
    dropAbsentClaim(next, displaced.id);
  }
  recordRecentPlayer(next, targetUser);
  bumpRevision(next, now, true);
  const isGuest = isGuestUserId(targetUser.id);
  const where = `**${dest.index + 1} · ${dest.label}**`;
  const seatedText = isGuest
    ? `Seated ${formatUserMention(targetUser)} on ${where}.`
    : `Seated ${formatUserMention(targetUser)} directly on ${where}.`;
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: displaced
      ? `${seatedText} ${displacedText(next, displaced)}`
      : seatedText,
    // Only waitlisted Discord members need a ping; an offer holder was already pinged
    ...(qIdx !== -1 && !isGuest
      ? {
          promoted: {
            user: targetUser,
            spotIndex: dest.index,
            spotLabel: `${dest.index + 1} · ${dest.label}`
          }
        }
      : {})
  };
}

export function moveToQueue(
  state: RoomState,
  targetUserId: string,
  preferredSpots: number[] | undefined,
  actor: LeaderActor,
  isMod: boolean,
  now: number,
  keepSeatOrOpts: boolean | { keepSeat?: boolean; queueOnly?: boolean; mergePrefs?: boolean } = false
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actor, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can move or assign players." };
  }
  const opts = typeof keepSeatOrOpts === "boolean" ? { keepSeat: keepSeatOrOpts } : keepSeatOrOpts;
  const keepSeat = Boolean(opts.keepSeat);
  const queueOnly = Boolean(opts.queueOnly);
  const mergePrefs = Boolean(opts.mergePrefs);
  const next = cloneState(state);
  const beforeVis = visibleQueueSignature(next);
  const seated = next.spots.find((s) => s.occupant?.id === targetUserId);
  const offered = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const user = seated?.occupant ?? offered?.pendingOffer?.user;

  if (queueOnly && (seated || offered)) {
    return { ok: false, error: "That player is already seated or has an active offer — check the roster." };
  }
  if (keepSeat && !seated) {
    return { ok: false, error: "That player is no longer seated — check the roster." };
  }

  if (keepSeat && seated && seated.occupant) {
    if (offered) {
      return {
        ok: false,
        error: `${formatUserMention(seated.occupant)} already has an active offer on **${offered.index + 1} · ${offered.label}**.`
      };
    }
    const existing = next.queue.findIndex((q) => q.user.id === targetUserId);
    if (existing === -1 && next.queue.length >= MAX_QUEUE) {
      return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
    }
    const reqWanted = queuePrefsFor(next, seated.occupant.id, preferredSpots);
    if (!("prefs" in reqWanted)) return reqWanted;
    let finalPrefs = reqWanted.prefs;
    let finalAnyOther = reqWanted.anyOther;
    if (mergePrefs && existing !== -1) {
      const prevEntry = next.queue[existing]!;
      const prevPrefs = prevEntry.preferredSpots ?? [];
      if (prevEntry.anyOtherSpot) {
        finalPrefs = next.spots.filter((s) => s.index !== seated.index).map((s) => s.index);
        finalAnyOther = true;
      } else {
        const merged = [...new Set([...prevPrefs, ...reqWanted.prefs])]
          .filter((i) => i !== seated.index)
          .sort((a, b) => a - b);
        finalPrefs = merged;
        finalAnyOther = reqWanted.anyOther || (merged.length > 1 && merged.length >= next.spots.length - 1);
      }
    }
    const rank = existing === -1 ? next.queue.length : existing;
    const existingTrain = existing !== -1 ? next.queue[existing]?.trainMinutes : null;
    next.queue[rank] = {
      user: seated.occupant,
      joinedAt: next.queue[rank]?.joinedAt ?? now,
      ...(finalPrefs.length > 0 ? { preferredSpots: finalPrefs } : {}),
      ...(finalAnyOther ? { anyOtherSpot: true } : {}),
      ...(existingTrain ? { trainMinutes: existingTrain } : {})
    };
    recordRecentPlayer(next, seated.occupant);
    const visualChanged = beforeVis !== visibleQueueSignature(next);
    bumpRevision(next, now, visualChanged);
    return {
      ok: true,
      state: next,
      visualChanged,
      reply: `Queued ${formatUserMention(seated.occupant)} for ${formatQueuePrefs(next, finalPrefs, finalAnyOther)} (**#${rank + 1}**) while staying on **${seated.index + 1} · ${seated.label}**.`
    };
  }

  const prefs = normalizePreferredSpots(preferredSpots, next.spots.length);

  if (user) {
    // A seated or offered player may already be waiting; keep that place in line
    const existing = next.queue.findIndex((q) => q.user.id === targetUserId);
    if (existing === -1 && next.queue.length >= MAX_QUEUE) {
      return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
    }
    if (seated) {
      recordSpotStint(next, seated, now, "vacated");
      seated.occupant = null;
      seated.seatedAt = null;
      seated.spotSeatedAt = null;
      seated.leavingAt = null;
    }
    const existingTrain =
      (existing !== -1 ? next.queue[existing]?.trainMinutes : null) ??
      offered?.pendingOffer?.trainMinutes ??
      null;
    if (offered) offered.pendingOffer = null;
    const rank = existing === -1 ? next.queue.length : existing;
    next.queue[rank] = {
      user,
      joinedAt: next.queue[rank]?.joinedAt ?? now,
      ...(prefs.length > 0 ? { preferredSpots: prefs } : {}),
      ...(existingTrain ? { trainMinutes: existingTrain } : {})
    };
    recordRecentPlayer(next, user);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Moved ${formatUserMention(user)} to waitlist **#${rank + 1}** (${formatSpotPrefList(prefs, next.spots)}).`
    };
  }

  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  const entry = next.queue[qIdx];
  if (!entry) return { ok: false, error: "That player is no longer in this room." };
  if (prefs.length > 0) entry.preferredSpots = prefs;
  else delete entry.preferredSpots;
  delete entry.anyOtherSpot;
  recordRecentPlayer(next, entry.user);
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `${formatUserMention(entry.user)} is now queued for ${formatSpotPrefList(prefs, next.spots)} (**#${qIdx + 1}**).`
  };
}

export function addGuestPlayer(
  state: RoomState,
  rawGuest: UserRef,
  spotIndex: number | null,
  actorId: LeaderActor,
  isMod: boolean,
  now: number,
  preferredSpots?: number[]
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can add in-game players." };
  }
  const guest = normalizeUser(rawGuest, state.world);
  const ignLower = (guest.ign || guest.name).toLowerCase();
  const matchesUser = (u: UserRef | null | undefined): boolean =>
    Boolean(u && (u.id === guest.id || (u.ign || u.name).toLowerCase() === ignLower));

  const alreadySeated = state.spots.find((s) => matchesUser(s.occupant));
  if (alreadySeated && spotIndex !== null) {
    return {
      ok: false,
      error: `**${guest.ign || guest.name}** is already on **${alreadySeated.index + 1} · ${alreadySeated.label}**.`
    };
  }
  const alreadyOffered = state.spots.find((s) => matchesUser(s.pendingOffer?.user));
  if (alreadyOffered) {
    return {
      ok: false,
      error: `**${guest.ign || guest.name}** already has an offer on **${alreadyOffered.index + 1} · ${alreadyOffered.label}**.`
    };
  }
  const qIdx = state.queue.findIndex((q) => matchesUser(q.user));
  if (qIdx !== -1 && !alreadySeated) {
    if (spotIndex === null) {
      const existing = state.queue[qIdx]!;
      const existingPrefs = existing.preferredSpots ?? [];
      const reqPrefs = normalizePreferredSpots(preferredSpots, state.spots.length);
      if (existingPrefs.length > 0 && (reqPrefs.length === 0 || reqPrefs.some((p) => !existingPrefs.includes(p)))) {
        const next = cloneState(state);
        const merged = reqPrefs.length === 0 ? [] : normalizePreferredSpots([...existingPrefs, ...reqPrefs], next.spots.length);
        const beforeVis = visibleQueueSignature(next);
        next.queue[qIdx] = {
          ...next.queue[qIdx]!,
          ...(merged.length > 0 ? { preferredSpots: merged } : {})
        };
        if (merged.length === 0) delete next.queue[qIdx]!.preferredSpots;
        const visualChanged = beforeVis !== visibleQueueSignature(next);
        bumpRevision(next, now, visualChanged);
        return {
          ok: true,
          state: next,
          visualChanged,
          reply: `Updated ${formatUserMention(existing.user)} at **#${qIdx + 1}** (${formatQueuePrefs(next, merged, false)}).`
        };
      }
    }
    return {
      ok: false,
      error: `**${guest.ign || guest.name}** is already **#${qIdx + 1}** in the waitlist.`
    };
  }

  const next = cloneState(state);
  if (alreadySeated && spotIndex === null && alreadySeated.occupant) {
    const seatedUser = alreadySeated.occupant;
    // Match the seated player's own queue entry by exact ID; reject if a different user in queue shares the IGN
    const ownQIdx = next.queue.findIndex((q) => q.user.id === seatedUser.id);
    if (ownQIdx === -1 && qIdx !== -1) {
      return {
        ok: false,
        error: `**${guest.ign || guest.name}** already matches another player at **#${qIdx + 1}** in the waitlist.`
      };
    }
    if (ownQIdx === -1 && next.queue.length >= MAX_QUEUE) {
      return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
    }
    const reqWanted = queuePrefsFor(next, seatedUser.id, preferredSpots);
    if (!("prefs" in reqWanted)) return reqWanted;

    let finalPrefs = reqWanted.prefs;
    let finalAnyOther = reqWanted.anyOther;
    if (ownQIdx !== -1) {
      const existingEntry = next.queue[ownQIdx]!;
      const existingPrefs = existingEntry.preferredSpots ?? [];
      if (existingEntry.anyOtherSpot) {
        return {
          ok: false,
          error: `**${seatedUser.ign || seatedUser.name}** is already **#${ownQIdx + 1}** in the waitlist for **Any other spot**.`
        };
      }
      if (!reqWanted.anyOther && reqWanted.prefs.every((p) => existingPrefs.includes(p))) {
        return {
          ok: false,
          error: `**${seatedUser.ign || seatedUser.name}** is already **#${ownQIdx + 1}** in the waitlist for ${formatQueuePrefs(next, existingPrefs, false)}.`
        };
      }
      const merged = reqWanted.anyOther
        ? next.spots.filter((s) => s.index !== alreadySeated.index).map((s) => s.index)
        : [...new Set([...existingPrefs, ...reqWanted.prefs])].filter((i) => i !== alreadySeated.index).sort((a, b) => a - b);
      finalPrefs = merged;
      finalAnyOther = reqWanted.anyOther || (merged.length > 1 && merged.length >= next.spots.length - 1);
    }

    const beforeVis = visibleQueueSignature(next);
    const rank = ownQIdx === -1 ? next.queue.length : ownQIdx;
    const existingTrain = ownQIdx !== -1 ? next.queue[ownQIdx]?.trainMinutes : null;
    next.queue[rank] = {
      user: seatedUser,
      joinedAt: next.queue[rank]?.joinedAt ?? now,
      ...(finalPrefs.length > 0 ? { preferredSpots: finalPrefs } : {}),
      ...(finalAnyOther ? { anyOtherSpot: true } : {}),
      ...(existingTrain ? { trainMinutes: existingTrain } : {})
    };
    recordRecentPlayer(next, seatedUser);
    const visualChanged = beforeVis !== visibleQueueSignature(next);
    bumpRevision(next, now, visualChanged);
    return {
      ok: true,
      state: next,
      visualChanged,
      reply: `Queued ${formatUserMention(seatedUser)} at **#${rank + 1}** (${formatQueuePrefs(next, finalPrefs, finalAnyOther)}) while staying on **${alreadySeated.index + 1} · ${alreadySeated.label}**.`
    };
  }
  if (spotIndex !== null) {
    const dest = next.spots[spotIndex];
    if (!dest) {
      return { ok: false, error: `Spot #${spotIndex + 1} does not exist on this map.` };
    }
    if (dest.occupant) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** is already occupied by ${formatUserMention(dest.occupant)}.`
      };
    }
    if (dest.pendingOffer && now < dest.pendingOffer.expiresAt) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** has a pending offer for ${formatUserMention(dest.pendingOffer.user)}.`
      };
    }
    dest.pendingOffer = null;
    dest.occupant = guest;
    dest.seatedAt = now;
    dest.spotSeatedAt = now;
    dest.leavingAt = null;
    recordRecentPlayer(next, guest);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Seated **${guest.ign || guest.name}** (in-game) on **${dest.index + 1} · ${dest.label}**.`
    };
  }

  if (next.queue.length >= MAX_QUEUE) {
    return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
  }
  const prefs = normalizePreferredSpots(preferredSpots, next.spots.length);
  const beforeVis = visibleQueueSignature(next);
  next.queue.push({
    user: guest,
    joinedAt: now,
    ...(prefs.length > 0 ? { preferredSpots: prefs } : {})
  });
  recordRecentPlayer(next, guest);
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Added **${guest.ign || guest.name}** (in-game) to waitlist at **#${next.queue.length}** (${formatSpotPrefList(prefs, next.spots)}).`
  };
}

/** A verified caller with no entry of their own leaves the one their other device made. */
export function leaveRoom(
  state: RoomState,
  actor: LeaderActor,
  now: number,
  scope: LeaveScope = "all"
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const next = cloneState(state);
  const ownId = actorUserId(actor);
  const userId = findRoomUser(next, ownId) ? ownId : (findVerifiedTwin(next, actor)?.id ?? ownId);
  const kept = next.leaderId === userId ? " You're still Party Leader." : "";
  const departing = findRoomUser(next, userId);
  const beforeVis = visibleQueueSignature(next);
  const done: string[] = [];
  let platformChanged = false;

  const seated = next.spots.find((s) => s.occupant?.id === userId);
  if (seated && (scope === "all" || scope === "seat")) {
    recordSpotStint(next, seated, now, "left");
    seated.occupant = null;
    seated.seatedAt = null;
    seated.spotSeatedAt = null;
    seated.leavingAt = null;
    platformChanged = true;
    done.push(`Left **${seated.index + 1} · ${seated.label}**.`);
  }

  const offered = next.spots.find((s) => s.pendingOffer?.user.id === userId);
  if (offered && (scope === "all" || scope === "offer")) {
    offered.pendingOffer = null;
    platformChanged = true;
    const gone = findRoomUser(next, userId) || seated ? "" : " and left the queue";
    done.push(`Passed on **${offered.index + 1} · ${offered.label}**${gone}.`);
  }

  const qIdx = next.queue.findIndex((q) => q.user.id === userId);
  if (qIdx !== -1 && (scope === "all" || scope === "queue")) {
    next.queue.splice(qIdx, 1);
    done.push("Removed you from the waitlist.");
  }

  if (done.length === 0) {
    const missing = {
      all: "You are not seated or in the waitlist.",
      seat: "You are not seated on a platform.",
      queue: "You are not in the waitlist.",
      offer: "You don't have an active spot offer."
    };
    return { ok: false, error: missing[scope] };
  }
  if (seated && (scope === "queue" || scope === "offer")) {
    done.push(`You're still on **${seated.index + 1} · ${seated.label}**.`);
  }
  settleDeparture(next, departing);
  const visualChanged = platformChanged || beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return { ok: true, state: next, visualChanged, reply: `${done.join(" ")}${kept}` };
}

/**
 * Without a scope the player is removed from their platform, offer and queue entry at once.
 * "seat" vacates their platform, or cancels the offer of a player who has none.
 */
export function removeUser(
  state: RoomState,
  targetUserId: string,
  actorId: LeaderActor,
  isMod: boolean,
  now: number,
  scope: LeaveScope = "all"
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can remove players." };
  }
  const next = cloneState(state);
  const beforeVis = visibleQueueSignature(next);
  const done: string[] = [];
  let platformChanged = false;
  const departing = findRoomUser(next, targetUserId);

  const seated = next.spots.find((s) => s.occupant?.id === targetUserId);
  if (seated && (scope === "all" || scope === "seat")) {
    done.push(`Removed ${formatUserMention(seated.occupant!)} from **${seated.index + 1} · ${seated.label}**.`);
    recordSpotStint(next, seated, now, "removed");
    seated.occupant = null;
    seated.seatedAt = null;
    seated.spotSeatedAt = null;
    seated.leavingAt = null;
    platformChanged = true;
  }
  const offered = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  if (offered && (scope === "all" || scope === "offer" || (scope === "seat" && !seated))) {
    const holder = offered.pendingOffer!.user;
    offered.pendingOffer = null;
    platformChanged = true;
    // An offer-only player is in neither the seats nor the waitlist, so this takes them out
    const gone = scope !== "all" && !findRoomUser(next, targetUserId) ? " They're no longer in the room." : "";
    done.push(`Cancelled ${formatUserMention(holder)}'s offer on **${offered.index + 1} · ${offered.label}**.${gone}`);
  }
  if (scope === "seat" && !platformChanged) {
    return { ok: false, error: "That player is no longer seated or offered a platform." };
  }
  if (scope === "offer" && !platformChanged) {
    return { ok: false, error: "That player no longer has an active offer." };
  }

  if (scope === "all" || scope === "queue") {
    const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
    if (qIdx !== -1) {
      const [removed] = next.queue.splice(qIdx, 1);
      done.push(`Removed ${formatUserMention(removed!.user)} from the waitlist.`);
    } else if (scope === "queue") {
      return { ok: false, error: "That player is no longer in the waitlist." };
    }
  }

  if (done.length === 0) return { ok: false, error: "That player is no longer in this room." };
  settleDeparture(next, departing);
  const visualChanged = platformChanged || beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return { ok: true, state: next, visualChanged, reply: done.join(" ") };
}

function settleDeparture(state: RoomState, departing: UserRef | null): void {
  if (departing?.ign) recordRecentPlayer(state, departing);
  dropAbsentClaim(state, departing?.id);
}

/** A requester who explicitly leaves or is removed from the room withdraws their Leadership request. */
function dropAbsentClaim(state: RoomState, departingId?: string | null): void {
  const claim = state.pendingLeaderClaim;
  if (!claim || !departingId || claim.requester.id !== departingId) return;
  if (!findRoomUser(state, claim.requester.id)) state.pendingLeaderClaim = null;
}

/** bumpRevision re-reads the Leader from their room entry, so that entry must carry the proof. */
function carryProof(state: RoomState, entry: UserRef, proven: UserRef): void {
  if (
    proven.verified &&
    proven.verifiedWorld &&
    entry.ign?.toLowerCase() === proven.ign?.toLowerCase() &&
    // Another device already holds this character's verified place
    !findVerifiedTwin(state, { ...proven, id: entry.id })
  ) {
    entry.verified = true;
    entry.verifiedWorld = proven.verifiedWorld;
  }
}

/** `target` is a room or recent player's ID, or a user the Worker resolved from a typed IGN. */
export function passLeader(
  state: RoomState,
  target: string | UserRef,
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can pass leadership." };
  }
  const next = cloneState(state);
  let user: UserRef;
  if (typeof target === "string") {
    const known = findRoomUser(next, target) ?? next.recentPlayers?.find((u) => u.id === target);
    if (!known) {
      return { ok: false, error: "That player is no longer on this map — type their IGN instead." };
    }
    user = { ...known };
  } else {
    user = normalizeUser(target, state.world);
    const entries = [
      ...next.spots.flatMap((s) => [s.occupant, s.pendingOffer?.user]),
      ...next.queue.map((q) => q.user)
    ].filter((u): u is UserRef => u?.id === user.id);
    for (const entry of entries) {
      // The resolved target was checked live, so it also revokes stale proof
      if (entry.ign?.toLowerCase() !== user.ign?.toLowerCase()) continue;
      if (user.verified) {
        carryProof(next, entry, user);
      } else {
        delete entry.verified;
        delete entry.verifiedWorld;
      }
    }
    if (entries[0]) user = { ...entries[0] };
  }
  // A guest ID can never act, so hold the role under the IGN instead
  if (isGuestUserId(user.id)) {
    const ign = user.ign || user.name;
    user = { ...user, id: ignLeaderId(ign), ign };
  }
  const gainsProof = isIgnUserId(user.id) && user.verified && !state.leader?.verified;
  if (state.leaderId === user.id && !gainsProof) {
    return { ok: false, error: "That player is already the Leader." };
  }
  setLeader(next, user);
  next.pendingLeaderClaim = null;
  next.leaderClaimCooldownUntil = null;
  bumpRevision(next, now, true);
  if (typeof target !== "string") forgetRecentPlayer(next, user.id);
  recordRecentPlayer(next, next.leader ?? user);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Leadership passed to **${next.leaderName ?? user.id}**.`
  };
}

export function stepDownLeader(
  state: RoomState,
  actor: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!state.leaderId) return { ok: false, error: "There is no Party Leader right now." };
  if (!canManageRoom(state, actor, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can step down the Party Leader." };
  }
  const next = cloneState(state);
  next.leaderId = null;
  next.leaderName = null;
  next.pendingLeaderClaim = null;
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: "Party Leader stepped down — anyone in this room can now claim it."
  };
}

export function claimLeader(
  state: RoomState,
  rawActor: UserRef,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const actor = normalizeUser(rawActor, state.world);
  // Taking over from an active Leader is a timed request they can decline
  if (!isMod && state.leaderId) return requestLeader(state, actor, now);
  const participant = findRoomUser(state, actor.id) ?? findVerifiedTwin(state, actor);
  const claimant = participant ? { ...participant } : actor;
  const displayName = claimant.ign || claimant.name;
  if (state.leaderId === claimant.id && state.leaderName === displayName) {
    return { ok: false, error: "You are already the Party Leader." };
  }
  const next = cloneState(state);
  const entry = findRoomUser(next, claimant.id);
  if (entry) carryProof(next, entry, actor);
  setLeader(next, entry ?? actor);
  next.pendingLeaderClaim = null;
  next.leaderClaimCooldownUntil = null;
  bumpRevision(next, now, true);
  recordRecentPlayer(next, next.leader ?? actor);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `You are now Party Leader (**${displayName}**).`
  };
}

export const LEADER_CLAIM_ALREADY_LEADER_ERROR = "You are already the Party Leader.";
export const LEADER_CLAIM_SEATED_ERROR =
  "Only a seated player can request Leadership from an active Leader.";
export const LEADER_CLAIM_JOIN_ERROR = "Join this map queue first, then claim Party Leader.";
export const LEADER_CLAIM_COOLDOWN_ERROR =
  "Leader recently confirmed active — try again in a moment.";
export const LEADER_CLAIM_OWN_PENDING_ERROR = "Your Leadership request is already active.";
export const LEADER_CLAIM_PENDING_ERROR = "A Leadership request is already in progress.";
export const LEADER_CLAIM_NONE_ERROR = "There is no pending Leadership request.";
export const LEADER_CLAIM_CANCEL_FORBIDDEN_ERROR =
  "Only the current Leader, Mod, or requester can cancel this request.";

/** Why this player cannot request Leadership from the active Leader right now; null if they can. */
export function leaderClaimBlocker(state: RoomState, actor: LeaderActor, now: number): string | null {
  const id = actorUserId(actor);
  if (isRoomLeader(state, actor)) return LEADER_CLAIM_ALREADY_LEADER_ERROR;
  const participant = findRoomUser(state, id) ?? findVerifiedTwin(state, actor);
  const claimantId = participant ? participant.id : id;
  if (state.leaderClaimCooldownUntil && now < state.leaderClaimCooldownUntil) {
    return LEADER_CLAIM_COOLDOWN_ERROR;
  }
  const claim = state.pendingLeaderClaim;
  if (claim && claim.expiresAt > now) {
    const isOwn =
      claim.requester.id === claimantId || sameVerifiedUser(claim.requester, actor, state.world);
    return isOwn ? LEADER_CLAIM_OWN_PENDING_ERROR : LEADER_CLAIM_PENDING_ERROR;
  }
  return null;
}

function requestLeader(state: RoomState, actor: UserRef, now: number): StateOutcome {
  const blocker = leaderClaimBlocker(state, actor, now);
  if (blocker) return { ok: false, error: blocker };
  const next = cloneState(state);
  const entry = findRoomUser(next, actor.id) ?? findVerifiedTwin(next, actor);
  if (entry) carryProof(next, entry, actor);
  const expiresAt = now + LEADER_CLAIM_TTL_MS;
  next.pendingLeaderClaim = { requester: { ...(entry ?? actor) }, requestedAt: now, expiresAt };
  bumpRevision(next, now, false);
  return {
    ok: true,
    state: next,
    visualChanged: false,
    reply: `Requested Party Leader — transfers <t:${Math.floor(expiresAt / 1000)}:R> unless the current Leader clicks Keep Leader.`
  };
}

export function cancelLeaderClaim(
  state: RoomState,
  actor: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const claim = state.pendingLeaderClaim;
  if (!claim) return { ok: false, error: LEADER_CLAIM_NONE_ERROR };
  const keeps = canManageRoom(state, actor, isMod);
  const requesterMatch =
    claim.requester.id === actorUserId(actor) ||
    findVerifiedTwin(state, actor)?.id === claim.requester.id ||
    sameVerifiedUser(claim.requester, actor, state.world);
  if (!keeps && !requesterMatch) {
    return { ok: false, error: LEADER_CLAIM_CANCEL_FORBIDDEN_ERROR };
  }
  const next = cloneState(state);
  next.pendingLeaderClaim = null;
  // Only a refusal starts the cooldown; withdrawing does not
  if (keeps) next.leaderClaimCooldownUntil = now + LEADER_CLAIM_COOLDOWN_MS;
  bumpRevision(next, now, false);
  return {
    ok: true,
    state: next,
    visualChanged: false,
    reply: keeps
      ? "Leadership confirmed — takeover request cancelled."
      : "Cancelled your Leadership request."
  };
}

export function expirePendingLeaderClaim(
  state: RoomState,
  now: number
): { state: RoomState; changed: boolean; visualChanged: boolean } {
  const claim = state.pendingLeaderClaim;
  if (state.status !== "active" || !claim || claim.expiresAt > now) {
    return { state, changed: false, visualChanged: false };
  }
  const next = cloneState(state);
  next.pendingLeaderClaim = null;
  const winner = findRoomUser(next, claim.requester.id) ?? claim.requester;
  setLeader(next, winner);
  next.leaderClaimCooldownUntil = null;
  bumpRevision(next, now, true);
  recordRecentPlayer(next, next.leader ?? winner);
  return { state: next, changed: true, visualChanged: true };
}

export function editChannel(
  state: RoomState,
  newCh: number,
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can change the channel." };
  }
  if (!Number.isInteger(newCh) || newCh < 1 || newCh > MAX_CHANNEL) {
    return { ok: false, error: `Channel must be a whole number from 1 to ${MAX_CHANNEL}.` };
  }
  if (state.ch === newCh) {
    return { ok: false, error: `Channel is already Ch. ${newCh}.` };
  }
  const next = cloneState(state);
  next.ch = newCh;
  // Channel number is shown in the Components V2 header text, not on the PNG
  bumpRevision(next, now, false);
  return {
    ok: true,
    state: next,
    visualChanged: false,
    reply: `Updated channel to **Ch. ${newCh}**.`
  };
}

export function editSpots(
  state: RoomState,
  newSpots: PresetSpot[],
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can edit platform spots." };
  }
  const bounded = newSpots.slice(0, MAX_SPOTS);
  if (bounded.length === 0) {
    return { ok: false, error: "Provide 1–8 platform spots (e.g. `Top@50/18`)." };
  }

  // Never silently evict someone if shrinking spot count
  for (let i = bounded.length; i < state.spots.length; i++) {
    const removed = state.spots[i]!;
    if (removed.occupant) {
      return {
        ok: false,
        error: `Move or remove ${formatUserMention(removed.occupant)} off **Spot ${removed.index + 1}** before reducing the map to ${bounded.length} spots.`
      };
    }
    if (removed.pendingOffer) {
      return {
        ok: false,
        error: `Cancel ${formatUserMention(removed.pendingOffer.user)}'s offer on **Spot ${removed.index + 1}** before reducing the map to ${bounded.length} spots.`
      };
    }
  }

  const next = cloneState(state);
  next.spots = bounded.map((s, idx) => {
    const prev = next.spots[idx];
    return {
      index: idx,
      label: sanitizeLabel(s.label, 24) || `Spot ${idx + 1}`,
      x: Math.max(0.05, Math.min(0.95, Number(s.x.toFixed(3)))),
      y: Math.max(0.05, Math.min(0.95, Number(s.y.toFixed(3)))),
      // Omitted note (pin-only saves, legacy callers) keeps the existing one
      note: s.note === undefined ? (prev?.note ?? null) : sanitizeNote(s.note),
      occupant: prev?.occupant ?? null,
      seatedAt: prev?.seatedAt ?? null,
      spotSeatedAt: prev?.spotSeatedAt ?? null,
      leavingAt: prev?.occupant ? (prev.leavingAt ?? null) : null,
      pendingOffer: prev?.pendingOffer ?? null
    };
  });
  next.queue = next.queue.filter((entry) => {
    const seated = next.spots.find((s) => s.occupant?.id === entry.user.id);
    let filtered: number[];
    if (seated) {
      // "Any other spot" keeps meaning that; a specific list only loses what was removed
      const prefs = entry.anyOtherSpot ? next.spots.map((s) => s.index) : (entry.preferredSpots ?? []);
      filtered = prefs.filter(
        (i) => i < next.spots.length && i !== seated.index
      );
      if (filtered.length === 0) return false;
    } else {
      filtered = normalizePreferredSpots(entry.preferredSpots, next.spots.length);
    }
    if (filtered.length > 0) entry.preferredSpots = filtered;
    else delete entry.preferredSpots;
    return true;
  });
  // Notes are card text only, so they never force a minimap re-render
  const visualChanged =
    next.spots.length !== state.spots.length ||
    next.spots.some((s, i) => {
      const prev = state.spots[i]!;
      return s.label !== prev.label || s.x !== prev.x || s.y !== prev.y;
    });
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Updated **${next.spots.length}** platform spots and pin positions.`
  };
}

export function closeRoom(
  state: RoomState,
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can end this map queue." };
  }
  const next = cloneState(state);
  next.status = "closed";
  next.pendingLeaderClaim = null;
  endAllStints(next, now);
  bumpRevision(next, now, false);
  return { ok: true, state: next, visualChanged: false, reply: "Ended the map queue." };
}

export const REOPEN_FORBIDDEN_ERROR = "Only the Party Leader or a Mod can reopen this map.";

/** Brings a closed map back with its spots, party, waitlist and history intact. */
export function reopenRoom(
  state: RoomState,
  actorId: LeaderActor,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status === "active") {
    return { ok: false, error: "This map queue is already active." };
  }
  // A Discord reservation that never posted was never a map
  if (state.status !== "closed" || (state.source !== "web" && !state.messageId)) {
    return { ok: false, error: "This map queue can't be reopened." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: REOPEN_FORBIDDEN_ERROR };
  }
  // Pending Discord work can delay the purge, so the window is checked here too
  if (now >= state.updatedAt + CLOSED_ROOM_PURGE_MS) {
    return { ok: false, error: "This map closed more than 24 hours ago. Open a new one." };
  }
  const next = cloneState(state);
  next.status = "active";
  next.pendingLeaderClaim = null;
  for (const spot of next.spots) {
    if (spot.pendingOffer && now >= spot.pendingOffer.expiresAt) spot.pendingOffer = null;
    if (!spot.occupant) continue;
    // New stint, so the closed downtime is not counted
    spot.spotSeatedAt = now;
    spot.seatedAt = spot.seatedAt ?? now;
    spot.leavingAt = null;
  }
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Reopened **${next.mapName}** (Ch. ${next.ch} · ${next.world}).`
  };
}

export const ETA_FORBIDDEN_ERROR = "Only the seated player, Leader, or a Mod can set a leave time.";

/** Short static countdown for places where Discord timestamps do not render. */
export function formatLeavingIn(leavingAt: number, now: number): string {
  const ms = leavingAt - now;
  if (ms <= 0) return "leaving soon";
  const total = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  const span = hours === 0 ? `${minutes}m` : minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  return `leaving in ~${span}`;
}

export const ETA_STALE_ERROR = "That player is no longer on that spot — please reopen and try again.";

/** Sets or clears (null / 0) when a seated player plans to leave. Text only, so no re-render. */
export function setSpotEta(
  state: RoomState,
  spotIndex: number,
  minutes: number | null,
  actor: LeaderActor,
  isMod: boolean,
  now: number = Date.now(),
  /** Who the caller saw on the spot; guards stale panels against editing a replacement. */
  expectedOccupantId?: string
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue has ended." };
  }
  const spot = Number.isInteger(spotIndex) ? state.spots[spotIndex] : undefined;
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  if (!spot.occupant) return { ok: false, error: "No one is seated on that spot." };
  if (expectedOccupantId !== undefined && spot.occupant.id !== expectedOccupantId) {
    return { ok: false, error: ETA_STALE_ERROR };
  }
  if (!canManageRoom(state, actor, isMod) && spot.occupant.id !== actorUserId(actor)) {
    return { ok: false, error: ETA_FORBIDDEN_ERROR };
  }
  const clear = minutes === null || minutes === 0;
  if (!clear && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_ETA_MINUTES)) {
    return { ok: false, error: `Leave time must be 1–${MAX_ETA_MINUTES} minutes (or clear).` };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  nextSpot.leavingAt = clear ? null : now + minutes * 60_000;
  bumpRevision(next, now, false);
  const who = `**${nextSpot.label}** (**${spot.occupant.ign || spot.occupant.name}**)`;
  return {
    ok: true,
    state: next,
    visualChanged: false,
    reply: nextSpot.leavingAt
      ? `Set leave time for ${who}: leaving <t:${Math.floor(nextSpot.leavingAt / 1000)}:R>.`
      : `Cleared leave time for ${who}.`
  };
}

export function expireRoom(state: RoomState, now: number): RoomState {
  const next = cloneState(state);
  next.status = "closed";
  next.pendingLeaderClaim = null;
  // A failed "opening" reservation was never a room, and a closed one has its stints already
  if (state.status === "active") endAllStints(next, now);
  for (const spot of next.spots) spot.leavingAt = null;
  next.revision += 1;
  next.updatedAt = now;
  return next;
}

export function refreshUserInRoom(
  state: RoomState,
  rawActor: UserRef,
  now: number
): MutationResult | null {
  if (state.status !== "active") return null;
  const actor = normalizeUser(rawActor, state.world);
  const next = cloneState(state);
  let changed = false;
  let visualChanged = false;
  const differs = (u: UserRef, fresh: UserRef = actor): boolean =>
    u.name !== fresh.name ||
    u.avatar !== fresh.avatar ||
    (u.ign ?? null) !== (fresh.ign ?? null) ||
    (u.maplePhotoUrl ?? null) !== (fresh.maplePhotoUrl ?? null) ||
    (u.level ?? null) !== (fresh.level ?? null) ||
    Boolean(u.verified) !== Boolean(fresh.verified) ||
    u.verifiedWorld !== fresh.verifiedWorld;
  // A refresh never adds a second verified entry beside this character's other device
  const twin = findVerifiedTwin(state, actor);
  const entryFor = (old: UserRef): UserRef => {
    const base =
      twin && !(old.verified && old.ign?.toLowerCase() === actor.ign?.toLowerCase())
        ? withProof(actor, state.world, false)
        : actor;
    const sameIgn = (old.ign ?? old.name).toLowerCase() === (base.ign ?? base.name).toLowerCase();
    return base.level == null && old.level != null && sameIgn ? { ...base, level: old.level } : base;
  };

  for (const spot of next.spots) {
    if (spot.occupant && spot.occupant.id === actor.id && differs(spot.occupant, entryFor(spot.occupant))) {
      spot.occupant = entryFor(spot.occupant);
      changed = true;
      visualChanged = true;
    }
    const offered = spot.pendingOffer?.user;
    if (offered && offered.id === actor.id && differs(offered, entryFor(offered))) {
      spot.pendingOffer!.user = entryFor(offered);
      changed = true;
      visualChanged = true;
    }
  }

  for (const entry of next.queue) {
    if (entry.user.id === actor.id && differs(entry.user, entryFor(entry.user))) {
      entry.user = entryFor(entry.user);
      changed = true;
    }
  }

  // Snapshots are compared as they would be written, or a twin makes every refresh a new revision
  const fallback = findRoomUser(state, actor.id) ?? actor;
  if (next.leaderId === actor.id) {
    const fresh = entryFor(next.leader ?? fallback);
    if (!next.leader || differs(next.leader, fresh)) {
      next.leader = fresh;
      next.leaderName = fresh.ign || fresh.name;
      changed = true;
    }
  }

  const claim = next.pendingLeaderClaim;
  if (claim?.requester.id === actor.id && differs(claim.requester, entryFor(claim.requester))) {
    claim.requester = entryFor(claim.requester);
    changed = true;
  }

  const recent = next.recentPlayers?.find((u) => u.id === actor.id);
  if (recent) {
    // A portrait merged from an earlier entry under this IGN is not a change
    const fresh = entryFor(recent);
    const maplePhotoUrl = fresh.maplePhotoUrl ?? recent.maplePhotoUrl;
    if (differs(recent, maplePhotoUrl ? { ...fresh, maplePhotoUrl } : fresh)) changed = true;
  }

  if (!changed) return null;
  // Replaced rather than merged so revoked proof cannot survive; an unlinked player is forgotten
  forgetRecentPlayer(next, actor.id);
  if (actor.ign) recordRecentPlayer(next, entryFor(recent ?? fallback));
  visualChanged ||= visibleQueueSignature(state) !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: "Updated your avatar on this board."
  };
}
