import { isAllowedClassicRankPhotoUrl } from "../classicrank.ts";
import { isGuestUserId, sanitizeLabel, validateAvatarHash } from "../discord-security.ts";
import { MAX_RECENT_PLAYERS, type RoomState, type UserRef, type World } from "../types.ts";

export function normalizeLevel(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return n >= 1 && n <= 300 ? n : null;
}

/** Cleans a user for one room; proof from the other world carries no badge or privilege there. */
export function normalizeUser(user: UserRef, world: World): UserRef {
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
export function recordRecentPlayer(state: RoomState, user: UserRef): void {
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

export function forgetRecentPlayer(state: RoomState, userId: string): void {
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

export function findRoomUser(state: RoomState, userId: string): UserRef | null {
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

export function formatUserMention(user: { id: string; name?: string; ign?: string | null }): string {
  // Only Discord IDs can be mentioned
  if (isGuestUserId(user.id) || isIgnUserId(user.id) || user.id.startsWith("web_")) {
    const label = user.ign || user.name || user.id.replace(/^(guest|ign|web)_/, "");
    return `**${label}**`;
  }
  return `<@${user.id}>`;
}

export function setLeader(state: RoomState, user: UserRef): void {
  // Proving a typed IGN retires any authority held by unverified namesakes.
  if (state.leaderId !== user.id || (isIgnUserId(user.id) && user.verified && !state.leader?.verified)) {
    delete state.managerVersion;
    delete state.managerDiscordIds;
  }
  state.leaderId = user.id;
  state.leaderName = user.ign || user.name;
  state.leader = { ...user };
}
