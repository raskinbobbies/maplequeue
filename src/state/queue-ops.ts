import { settleDeparture } from "./seat-ops.ts";
import { isGuestUserId } from "../discord-security.ts";
import { MAX_ETA_MINUTES, MAX_QUEUE, type RoomState, type Spot, type UserRef } from "../types.ts";
import {
  canManageRoom,
  findVerifiedTwin,
  formatUserMention,
  normalizeUser,
  recordRecentPlayer,
  setLeader,
  type LeaderActor
} from "./identity.ts";
import {
  bumpRevision,
  cloneState,
  normalizePreferredSpots,
  offerExpired,
  recordSpotStint,
  visibleQueueSignature,
  type MutationError,
  type MutationResult,
  type StateOutcome
} from "./shared.ts";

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

function formatSpotPrefList(indices: number[], spots: RoomState["spots"]): string {
  if (indices.length === 0) return "**Any spot**";
  return indices
    .map((idx) => `**${idx + 1} · ${spots[idx]?.label ?? `Spot ${idx + 1}`}**`)
    .join(", ");
}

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

export function joinQueue(
  state: RoomState,
  rawUser: UserRef,
  now: number,
  preferredSpots?: number[],
  trainMinutes?: number | null,
  availableAt?: number | null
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
    return { ok: false, error: `You are already **#${qIdx + 1}** overall in the waitlist.` };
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
    const entry = adopted.state.queue.find(q => q.user.id === user.id);
    if (entry) {
      if (availableAt) entry.availableAt = availableAt;
      else delete entry.availableAt;
    }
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
    ...(availableAt ? { availableAt } : {}),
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
    reply: `Joined waitlist at **#${next.queue.length}** overall (${formatQueuePrefs(next, prefs, wanted.anyOther)}${trainNote}). The Party Leader will bump you when a spot opens.`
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
  trainMinutes?: number | null,
  availableAt?: number | null
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const qIdx = state.queue.findIndex((q) => q.user.id === userId);
  if (qIdx === -1) {
    // If the Leader offered this player a spot while the train-time selector was open, save trainMinutes on the offer
    if (preferredSpots === undefined && trainMinutes !== undefined) {
      const offerIdx = state.spots.findIndex(
        (s) => s.pendingOffer?.user.id === userId && !offerExpired(s.pendingOffer, now)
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

  const startChanged = availableAt !== undefined && (entry.availableAt ?? null) !== availableAt;
  if (!prefsChanged && !trainChanged && !startChanged) {
    if (availableAt !== undefined) {
      return { ok: true, state: next, visualChanged: false, reply: "Your start time is unchanged." };
    }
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
  if (startChanged) {
    if (availableAt) entry.availableAt = availableAt;
    else delete entry.availableAt;
  }
  if (trainChanged) {
    if (nextTrain !== null) entry.trainMinutes = nextTrain;
    else delete entry.trainMinutes;
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  if (startChanged && !prefsChanged && !trainChanged) {
    return { ok: true, state: next, visualChanged,
      reply: availableAt ? "Start time updated. Your queue position is unchanged." : "Start time cleared." };
  }
  if (!prefsChanged && trainChanged) {
    return {
      ok: true,
      state: next,
      visualChanged,
      reply:
        nextTrain !== null
          ? `Updated your planned training time to **${formatTrainDuration(nextTrain)}** (still **#${qIdx + 1}** overall in queue).`
          : `Cleared your planned training time (still **#${qIdx + 1}** overall in queue).`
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
    reply: `Updated your waitlist spot preference to ${formatQueuePrefs(next, nextPrefs, nextAnyOther)}${trainNote} (still **#${qIdx + 1}** overall in queue).`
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
      reply: `${formatUserMention(moved.user)} is already **#${fromIdx + 1}** overall in the waitlist.`
    };
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Moved ${formatUserMention(moved.user)} to **#${insertAt + 1}** overall in the waitlist.`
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
      ...(next.queue[rank]?.availableAt ? { availableAt: next.queue[rank]!.availableAt } : {}),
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
    const start = next.queue[existing]?.availableAt ?? offered?.pendingOffer?.availableAt;
    if (offered) offered.pendingOffer = null;
    const rank = existing === -1 ? next.queue.length : existing;
    next.queue[rank] = {
      user,
      joinedAt: next.queue[rank]?.joinedAt ?? now,
      ...(prefs.length > 0 ? { preferredSpots: prefs } : {}),
      ...(start ? { availableAt: start } : {}),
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
  preferredSpots?: number[],
  trainMinutes?: number,
  replaceOccupantId?: string,
  availableAt?: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can add in-game players." };
  }
  // A lookup can outlast the original seat. Never redirect a replacement to
  // an open spot, a different person or the waitlist.
  if (replaceOccupantId !== undefined &&
      (spotIndex === null || state.spots[spotIndex]?.occupant?.id !== replaceOccupantId)) {
    return { ok: false, error: "The player on this spot changed. Check the roster and try again." };
  }
  const train = normalizeTrainMinutes(trainMinutes);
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
          ...(availableAt && isGuestUserId(existing.user.id) ? { availableAt } : {}),
          ...(train && isGuestUserId(existing.user.id) ? { trainMinutes: train } : {}),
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
      error: `**${guest.ign || guest.name}** is already **#${qIdx + 1}** overall in the waitlist.`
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
        error: `**${guest.ign || guest.name}** already matches another player at **#${qIdx + 1}** overall in the waitlist.`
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
    const existingTrain = next.queue[rank]?.trainMinutes;
    const canSetTiming = ownQIdx === -1 || isGuestUserId(seatedUser.id);
    const planned = canSetTiming ? train ?? existingTrain : existingTrain;
    const start = (canSetTiming ? availableAt : undefined) ?? next.queue[rank]?.availableAt;
    next.queue[rank] = {
      user: seatedUser,
      joinedAt: next.queue[rank]?.joinedAt ?? now,
      ...(finalPrefs.length > 0 ? { preferredSpots: finalPrefs } : {}),
      ...(finalAnyOther ? { anyOtherSpot: true } : {}),
      ...(start ? { availableAt: start } : {}),
      ...(planned ? { trainMinutes: planned } : {})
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
    const replaced = dest.occupant;
    if (replaced && replaceOccupantId === undefined) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** is already occupied by ${formatUserMention(replaced)}.`
      };
    }
    if (dest.pendingOffer && !offerExpired(dest.pendingOffer, now)) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** has a pending offer for ${formatUserMention(dest.pendingOffer.user)}.`
      };
    }
    if (replaced) recordSpotStint(next, dest, now, "replaced");
    dest.pendingOffer = null;
    dest.occupant = guest;
    dest.seatedAt = now;
    dest.spotSeatedAt = now;
    dest.leavingAt = train ? now + train * 60_000 : null;
    if (replaced) settleDeparture(next, replaced);
    recordRecentPlayer(next, guest);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: replaced
        ? `Replaced ${formatUserMention(replaced)} with **${guest.ign || guest.name}** on **${dest.index + 1} · ${dest.label}**.`
        : `Seated **${guest.ign || guest.name}** (in-game) on **${dest.index + 1} · ${dest.label}**.`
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
    ...(availableAt ? { availableAt } : {}),
    ...(train ? { trainMinutes: train } : {}),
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
