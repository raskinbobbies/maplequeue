import { isGuestUserId } from "../discord-security.ts";
import {
  LEADER_CLAIM_COOLDOWN_MS,
  LEADER_CLAIM_TTL_MS,
  type RoomState,
  type UserRef
} from "../types.ts";
import {
  actorUserId,
  canManageRoom,
  findRoomUser,
  findVerifiedTwin,
  forgetRecentPlayer,
  ignLeaderId,
  isIgnUserId,
  isRoomLeader,
  normalizeUser,
  recordRecentPlayer,
  sameVerifiedUser,
  setLeader,
  type LeaderActor
} from "./identity.ts";
import { bumpRevision, cloneState, type StateOutcome } from "./shared.ts";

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
  delete next.managerVersion;
  delete next.managerDiscordIds;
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
