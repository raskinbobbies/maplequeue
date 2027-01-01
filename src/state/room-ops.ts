import { sanitizeLabel, sanitizeNote } from "../discord-security.ts";
import {
  CLOSED_ROOM_PURGE_MS,
  MAX_CHANNEL,
  MAX_SPOTS,
  ROOM_TTL_MS,
  type PresetSpot,
  type RoomState,
  type UserRef,
  type World
} from "../types.ts";
import {
  canManageRoom,
  findRoomUser,
  findVerifiedTwin,
  forgetRecentPlayer,
  formatUserMention,
  normalizeUser,
  recordRecentPlayer,
  withProof,
  type LeaderActor
} from "./identity.ts";
import {
  bumpRevision,
  cloneState,
  normalizePreferredSpots,
  offerExpired,
  recordSpotStint,
  visibleQueueSignature,
  type MutationResult,
  type StateOutcome
} from "./shared.ts";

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

/** Closing keeps the occupants in the snapshot but ends their stints. */
function endAllStints(state: RoomState, now: number): void {
  for (const spot of state.spots) {
    recordSpotStint(state, spot, now, "closed");
    spot.spotSeatedAt = null;
    spot.leavingAt = null;
  }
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
  delete next.managerVersion;
  delete next.managerDiscordIds;
  next.pendingLeaderClaim = null;
  endAllStints(next, now);
  bumpRevision(next, now, false);
  next.expiresAt = now + CLOSED_ROOM_PURGE_MS;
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
    if (spot.pendingOffer && offerExpired(spot.pendingOffer, now)) spot.pendingOffer = null;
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

export function expireRoom(state: RoomState, now: number): RoomState {
  const next = cloneState(state);
  next.status = "closed";
  delete next.managerVersion;
  delete next.managerDiscordIds;
  next.pendingLeaderClaim = null;
  // A failed "opening" reservation was never a room, and a closed one has its stints already
  if (state.status === "active") endAllStints(next, now);
  for (const spot of next.spots) spot.leavingAt = null;
  next.revision += 1;
  next.updatedAt = now;
  next.expiresAt = now + CLOSED_ROOM_PURGE_MS;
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
