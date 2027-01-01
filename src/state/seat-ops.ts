import { isGuestUserId, sanitizeLabel } from "../discord-security.ts";
import {
  COVER_REQUEST_COOLDOWN_MS,
  MAX_ETA_MINUTES,
  OFFER_TTL_MS,
  type RoomState,
  type UserRef
} from "../types.ts";
import {
  actorUserId,
  canManageRoom,
  findRoomUser,
  findVerifiedTwin,
  formatUserMention,
  normalizeUser,
  recordRecentPlayer,
  setLeader,
  withProof,
  type LeaderActor
} from "./identity.ts";
import {
  bumpRevision,
  cloneState,
  firstReadyWaiter,
  offerExpired,
  recordSpotStint,
  visibleQueueSignature,
  type StateOutcome
} from "./shared.ts";

export type LeaveScope = "all" | "seat" | "queue" | "offer";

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

function ensureLeaderWhenSeated(state: RoomState, user: UserRef): void {
  if (!state.leaderId && !isGuestUserId(user.id)) setLeader(state, user);
}

export function expirePendingOffers(state: RoomState, now: number): RoomState | null {
  if (state.status !== "active") return null;
  let expiredAny = false;
  for (const spot of state.spots) {
    if (spot.pendingOffer && offerExpired(spot.pendingOffer, now)) {
      expiredAny = true;
      break;
    }
  }
  if (!expiredAny) return null;
  const next = cloneState(state);
  for (const spot of next.spots) {
    if (spot.pendingOffer && offerExpired(spot.pendingOffer, now)) {
      const expiredUserId = spot.pendingOffer.user.id;
      spot.pendingOffer = null;
      dropAbsentClaim(next, expiredUserId);
    }
  }
  bumpRevision(next, now, true);
  return next;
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
  if (spot.pendingOffer && !offerExpired(spot.pendingOffer, now)) {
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
  const recipient = targetUserId ?? firstReadyWaiter(next, spotIndex, now)?.user.id;
  const qIdx = next.queue.findIndex(q => q.user.id === recipient);
  if (qIdx === -1) {
    return {
      ok: false,
      error: targetUserId
        ? "That player is no longer in the waitlist."
        : `No one in the waitlist is ready for **${nextSpot.index + 1} · ${nextSpot.label}** — use **Manage Players** to seat someone manually.`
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

  const expiresAt = isGuestUserId(entry.user.id) ? null : now + OFFER_TTL_MS;
  nextSpot.pendingOffer = {
    user: entry.user,
    offeredAt: now,
    ...(entry.availableAt ? { availableAt: entry.availableAt } : {}),
    expiresAt,
    ...(entry.trainMinutes ? { trainMinutes: entry.trainMinutes } : {})
  };
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Offered **${nextSpot.index + 1} · ${nextSpot.label}** to ${formatUserMention(entry.user)}${
      expiresAt === null ? ". No expiry. Click **✓ Claim Spot** for them when ready." : " (5 min to claim)."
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
  if (offerExpired(offer, now)) {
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

export interface SeatReplacement {
  fromSpot: number;
  occupantId: string;
}

export function seatOrMoveUser(
  state: RoomState,
  targetUserId: string,
  targetSpotIndex: number,
  actorId: LeaderActor,
  isMod: boolean,
  now: number,
  replacement?: SeatReplacement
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

  // Check both seats in the same mutation. A stale replacement must never
  // fall through to seating a waiter or displacing a different player.
  const fromSpot = next.spots.find((s) => s.occupant?.id === targetUserId);
  if (replacement && (fromSpot?.index !== replacement.fromSpot || dest.occupant?.id !== replacement.occupantId)) {
    return { ok: false, error: "The roster changed. Check both spots and try again." };
  }
  if (fromSpot) {
    if (fromSpot.index === dest.index) {
      return { ok: false, error: `That player is already on **${dest.index + 1} · ${dest.label}**.` };
    }
    if (dest.pendingOffer && dest.pendingOffer.user.id !== targetUserId && !offerExpired(dest.pendingOffer, now)) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** has a pending offer for ${formatUserMention(dest.pendingOffer.user)}. Remove it first.`
      };
    }
    const replaced = replacement ? dest.occupant : null;
    const displaced = replacement ? null : dest.occupant;
    // A swap would seat the other player on a spot that is promised to someone else
    if (
      displaced &&
      fromSpot.pendingOffer &&
      fromSpot.pendingOffer.user.id !== displaced.id &&
      !offerExpired(fromSpot.pendingOffer, now)
    ) {
      return {
        ok: false,
        error: `**${fromSpot.index + 1} · ${fromSpot.label}** has a pending offer for ${formatUserMention(fromSpot.pendingOffer.user)}. Remove it first.`
      };
    }
    const displacedSeatedAt = displaced ? dest.seatedAt : null;
    const displacedLeavingAt = displaced ? dest.leavingAt ?? null : null;
    const destOfferPlanned =
      dest.pendingOffer?.user.id === targetUserId ? (dest.pendingOffer.trainMinutes ?? null) : null;
    const displacedOfferPlanned =
      displaced && fromSpot.pendingOffer?.user.id === displaced.id
        ? (fromSpot.pendingOffer.trainMinutes ?? null)
        : null;
    const reason = displaced ? "swapped" : "moved";
    recordSpotStint(next, fromSpot, now, reason);
    recordSpotStint(next, dest, now, replaced ? "replaced" : reason);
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
    if (replaced) settleDeparture(next, replaced);
    recordRecentPlayer(next, dest.occupant!);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: displaced
        ? `Swapped ${formatUserMention(dest.occupant!)} (**${dest.index + 1} · ${dest.label}**) and ${formatUserMention(displaced)} (**${fromSpot.index + 1} · ${fromSpot.label}**).`
        : `Moved ${formatUserMention(dest.occupant!)} to **${dest.index + 1} · ${dest.label}**.` +
          (replaced ? ` ${displacedText(next, replaced)}` : "")
    };
  }

  const offerRow = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  const targetUser = offerRow?.pendingOffer?.user ?? next.queue[qIdx]?.user;
  if (!targetUser) return { ok: false, error: "That player is no longer in this room." };
  if (dest.index !== offerRow?.index && dest.pendingOffer && !offerExpired(dest.pendingOffer, now)) {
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

export function settleDeparture(state: RoomState, departing: UserRef | null): void {
  if (departing?.ign) recordRecentPlayer(state, departing);
  dropAbsentClaim(state, departing?.id);
}

/** A requester who explicitly leaves or is removed from the room withdraws their Leadership request. */
function dropAbsentClaim(state: RoomState, departingId?: string | null): void {
  const claim = state.pendingLeaderClaim;
  if (!claim || !departingId || claim.requester.id !== departingId) return;
  if (!findRoomUser(state, claim.requester.id)) state.pendingLeaderClaim = null;
}

export const ETA_FORBIDDEN_ERROR = "Only the seated player, Leader, or a Mod can set a leave time.";

/** Short leave-time estimate for places where Discord timestamps do not render. */
export function formatLeavingIn(leavingAt: number, now: number): string {
  const ms = leavingAt - now;
  if (ms === 0) return "due now";
  if (ms < 0 && ms > -60_000) return "<1m over";
  const total = ms < 0 ? Math.floor(-ms / 60_000) : Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  const span = hours === 0 ? `${minutes}m` : minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  return ms < 0 ? `${span} over` : `leaving in ~${span}`;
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
      ? `Set leave time for ${who}: leaving at <t:${Math.floor(nextSpot.leavingAt / 1000)}:t>.`
      : `Cleared leave time for ${who}.`
  };
}

export const COVER_NOT_LINKED_ERROR = "Link this map to a Discord channel first to ping for cover.";
export const COVER_OFFER_ACTIVE_ERROR = "That spot already has a pending offer.";
export const COVER_COOLDOWN_PREFIX = "Cover was already requested for";

function formatShortWait(remainingMs: number): string {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) return `${secs}s`;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

/** Requests a `@here` cover ping in the linked Discord thread (5-minute cooldown per spot). */
export function requestCover(
  state: RoomState,
  spotIndex: number,
  actor: UserRef,
  now: number = Date.now()
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue has ended." };
  }
  if (!state.messageId || !state.channelId || state.channelId === "web") {
    return { ok: false, error: COVER_NOT_LINKED_ERROR };
  }
  const spot = Number.isInteger(spotIndex) ? state.spots[spotIndex] : undefined;
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  if (spot.pendingOffer) {
    return { ok: false, error: COVER_OFFER_ACTIVE_ERROR };
  }
  if (spot.coverRequestedAt != null && now - spot.coverRequestedAt < COVER_REQUEST_COOLDOWN_MS) {
    const wait = formatShortWait(COVER_REQUEST_COOLDOWN_MS - (now - spot.coverRequestedAt));
    return {
      ok: false,
      error: `${COVER_COOLDOWN_PREFIX} **${spot.label}**. Try again in ${wait}.`
    };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  nextSpot.coverRequestedAt = now;
  bumpRevision(next, now, false);

  const requesterName = sanitizeLabel(actor.ign || actor.name, 32) || "Someone";
  const spotLabel = `${nextSpot.index + 1} · ${nextSpot.label}`;
  return {
    ok: true,
    state: next,
    visualChanged: false,
    reply: `Pinged Discord for cover on **${spotLabel}**.`,
    coverRequest: {
      spotIndex: nextSpot.index,
      spotLabel,
      requesterName,
      isOpen: !nextSpot.occupant,
      leavingAt: nextSpot.occupant ? (nextSpot.leavingAt ?? null) : null,
      requestedAt: now
    }
  };
}
