import type { PresetSpot, RoomState, UserRef, World } from "./types.ts";
import { MAX_QUEUE, MAX_SPOTS, MAX_VISUAL_QUEUE, ROOM_TTL_MS } from "./types.ts";
import { sanitizeLabel, validateAvatarHash } from "./discord-security.ts";
import { isAllowedClassicRankPhotoUrl } from "./classicrank.ts";

export interface MutationResult {
  ok: true;
  state: RoomState;
  visualChanged: boolean;
  reply: string;
  promoted?: { user: UserRef; spotIndex: number; spotLabel: string };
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

function normalizeUser(user: UserRef): UserRef {
  const ign = user.ign ? sanitizeLabel(user.ign, 16) || null : null;
  const maplePhotoUrl = isAllowedClassicRankPhotoUrl(user.maplePhotoUrl)
    ? user.maplePhotoUrl
    : null;
  return {
    id: user.id,
    name: sanitizeLabel(user.name, 32) || "Player",
    avatar: validateAvatarHash(user.avatar),
    ...(ign ? { ign } : {}),
    ...(maplePhotoUrl ? { maplePhotoUrl } : {})
  };
}

function cloneState(state: RoomState): RoomState {
  return {
    ...state,
    spots: state.spots.map((s) => ({
      ...s,
      occupant: s.occupant ? { ...s.occupant } : null
    })),
    queue: state.queue.map((q) => ({
      ...q,
      user: { ...q.user }
    }))
  };
}

function bumpRevision(state: RoomState, now: number, visualChanged: boolean): RoomState {
  state.revision += 1;
  if (visualChanged) state.visualRevision += 1;
  state.updatedAt = now;
  state.expiresAt = now + ROOM_TTL_MS;
  return state;
}

function visibleQueueSignature(state: RoomState): string {
  const top = state.queue
    .slice(0, MAX_VISUAL_QUEUE)
    .map((q) => `${q.user.id}:${q.user.avatar ?? ""}:${q.user.maplePhotoUrl ?? ""}:${q.user.ign ?? ""}`)
    .join(",");
  const hasOverflow = state.queue.length > MAX_VISUAL_QUEUE ? "1" : "0";
  return `${top}|${hasOverflow}`;
}

export function isRoomLeader(state: RoomState, userId: string): boolean {
  if (!state.leaderId || state.leaderId !== userId) return false;
  // Leader must still be a current seated member (or #1 in queue if all spots are vacant)
  if (state.spots.some((s) => s.occupant?.id === userId)) return true;
  const anySeated = state.spots.some((s) => s.occupant !== null);
  return !anySeated && state.queue[0]?.user.id === userId;
}

export function canManageRoom(state: RoomState, actorId: string, isMod: boolean): boolean {
  return isMod || isRoomLeader(state, actorId);
}

function reconcileLeaderOnDeparture(state: RoomState, departedUserId: string): string | null {
  if (state.leaderId !== departedUserId) return null;
  const remaining = state.spots
    .filter((s): s is typeof s & { occupant: UserRef; seatedAt: number } =>
      s.occupant !== null && s.seatedAt !== null
    )
    .sort((a, b) => a.seatedAt - b.seatedAt || a.index - b.index);
  if (remaining[0]) {
    state.leaderId = remaining[0].occupant.id;
    return state.leaderId;
  }
  if (state.queue[0]) {
    state.leaderId = state.queue[0].user.id;
    return state.leaderId;
  }
  state.leaderId = null;
  return null;
}

function ensureLeaderWhenSeated(state: RoomState, userId: string): void {
  if (!state.leaderId || !state.spots.some((s) => s.occupant?.id === state.leaderId)) {
    state.leaderId = userId;
  }
}

export function createRoom(input: CreateRoomInput): RoomState {
  const spots = input.spots.slice(0, MAX_SPOTS);
  if (spots.length === 0) {
    throw new Error("At least one platform is required");
  }
  const creator = normalizeUser(input.creator);
  return {
    roomId: input.roomId,
    guildId: input.guildId,
    channelId: input.channelId,
    messageId: null,
    mapSlug: input.mapSlug,
    mapName: sanitizeLabel(input.mapName, 56) || "Custom Map",
    shortName: sanitizeLabel(input.shortName, 16) || "Map",
    ch: Math.max(1, Math.min(99, Math.trunc(input.ch))),
    world: input.world,
    leaderId: creator.id,
    spots: spots.map((s, idx) => ({
      index: idx,
      label: sanitizeLabel(s.label, 24) || `Spot ${idx + 1}`,
      x: s.x,
      y: s.y,
      occupant: idx === 0 ? creator : null,
      seatedAt: idx === 0 ? input.now : null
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

export function joinQueue(state: RoomState, rawUser: UserRef, now: number): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const user = normalizeUser(rawUser);
  const seated = state.spots.find((s) => s.occupant?.id === user.id);
  if (seated) {
    return { ok: false, error: `You are already on **${seated.index + 1} · ${seated.label}**.` };
  }
  const qIdx = state.queue.findIndex((q) => q.user.id === user.id);
  if (qIdx !== -1) {
    return { ok: false, error: `You are already **#${qIdx + 1}** in the waitlist.` };
  }

  const next = cloneState(state);
  const firstOpen = next.spots.find((s) => s.occupant === null);
  if (firstOpen && next.queue.length === 0) {
    firstOpen.occupant = user;
    firstOpen.seatedAt = now;
    ensureLeaderWhenSeated(next, user.id);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `You took **${firstOpen.index + 1} · ${firstOpen.label}**.`
    };
  }

  if (next.queue.length >= MAX_QUEUE) {
    return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
  }

  const beforeVis = visibleQueueSignature(next);
  next.queue.push({ user, joinedAt: now });
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Joined waitlist at **#${next.queue.length}**.`
  };
}

export function fillOrTakeSpot(
  state: RoomState,
  spotIndex: number,
  rawActor: UserRef,
  isMod: boolean,
  now: number,
  intent: "fill" | "take" = "fill"
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const spot = state.spots[spotIndex];
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  if (spot.occupant) {
    return { ok: false, error: `**${spot.index + 1} · ${spot.label}** is already taken.` };
  }

  const actor = normalizeUser(rawActor);
  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;

  if (next.queue.length === 0) {
    if (intent === "fill") {
      return {
        ok: false,
        error: "Waitlist is now empty — click **Take Spot** if you want to take this platform."
      };
    }
    const existing = next.spots.find((s) => s.occupant?.id === actor.id);
    if (existing) {
      return {
        ok: false,
        error: `You are already on **${existing.index + 1} · ${existing.label}**. Leave first to switch spots.`
      };
    }
    nextSpot.occupant = actor;
    nextSpot.seatedAt = now;
    ensureLeaderWhenSeated(next, actor.id);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `You took **${nextSpot.index + 1} · ${nextSpot.label}**.`
    };
  }

  if (intent === "take") {
    return {
      ok: false,
      error: "Someone joined the waitlist — use **↑ Fill #1** to promote in FIFO order."
    };
  }

  const anySeated = next.spots.some((s) => s.occupant !== null);
  const isSeated = next.spots.some((s) => s.occupant?.id === actor.id);
  const isFirstInQueue = next.queue[0]?.user.id === actor.id;
  const isInQueue = next.queue.some((q) => q.user.id === actor.id);
  const canFill =
    canManageRoom(next, actor.id, isMod) ||
    isSeated ||
    isFirstInQueue ||
    (!anySeated && isInQueue);

  if (!canFill) {
    return {
      ok: false,
      error: "Only the Leader, a seated party member, Waitlist #1, or a Mod can fill an open spot."
    };
  }

  const entry = next.queue.shift()!;
  nextSpot.occupant = entry.user;
  nextSpot.seatedAt = now;
  ensureLeaderWhenSeated(next, entry.user.id);
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Promoted <@${entry.user.id}> to **${nextSpot.index + 1} · ${nextSpot.label}**.`,
    promoted: {
      user: entry.user,
      spotIndex: nextSpot.index,
      spotLabel: `${nextSpot.index + 1} · ${nextSpot.label}`
    }
  };
}

export function leaveRoom(state: RoomState, userId: string, now: number): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const next = cloneState(state);
  const seated = next.spots.find((s) => s.occupant?.id === userId);
  if (seated) {
    seated.occupant = null;
    seated.seatedAt = null;
    const newLeader = reconcileLeaderOnDeparture(next, userId);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: newLeader
        ? `Left **${seated.index + 1} · ${seated.label}**. Leadership passed to <@${newLeader}>.`
        : `Left **${seated.index + 1} · ${seated.label}**.`
    };
  }

  const qIdx = next.queue.findIndex((q) => q.user.id === userId);
  if (qIdx !== -1) {
    const beforeVis = visibleQueueSignature(next);
    next.queue.splice(qIdx, 1);
    const newLeader = reconcileLeaderOnDeparture(next, userId);
    const visualChanged = beforeVis !== visibleQueueSignature(next) || newLeader !== null;
    bumpRevision(next, now, visualChanged);
    return {
      ok: true,
      state: next,
      visualChanged,
      reply: newLeader
        ? `Removed you from the waitlist. Leadership passed to <@${newLeader}>.`
        : "Removed you from the waitlist."
    };
  }

  return { ok: false, error: "You are not seated or in the waitlist." };
}

export function removeUser(
  state: RoomState,
  targetUserId: string,
  actorId: string,
  isMod: boolean,
  now: number,
  scope?: "seat" | "queue"
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can remove players." };
  }
  const next = cloneState(state);

  if (scope !== "queue") {
    const seated = next.spots.find((s) => s.occupant?.id === targetUserId);
    if (seated) {
      seated.occupant = null;
      seated.seatedAt = null;
      const newLeader = reconcileLeaderOnDeparture(next, targetUserId);
      bumpRevision(next, now, true);
      return {
        ok: true,
        state: next,
        visualChanged: true,
        reply: newLeader
          ? `Removed <@${targetUserId}> from **${seated.index + 1} · ${seated.label}**. Leadership passed to <@${newLeader}>.`
          : `Removed <@${targetUserId}> from **${seated.index + 1} · ${seated.label}**.`
      };
    }
    if (scope === "seat") {
      return { ok: false, error: "That player is no longer seated on a platform." };
    }
  }

  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  if (qIdx !== -1) {
    const beforeVis = visibleQueueSignature(next);
    next.queue.splice(qIdx, 1);
    const newLeader = reconcileLeaderOnDeparture(next, targetUserId);
    const visualChanged = beforeVis !== visibleQueueSignature(next) || newLeader !== null;
    bumpRevision(next, now, visualChanged);
    return {
      ok: true,
      state: next,
      visualChanged,
      reply: newLeader
        ? `Removed <@${targetUserId}> from the waitlist. Leadership passed to <@${newLeader}>.`
        : `Removed <@${targetUserId}> from the waitlist.`
    };
  }
  if (scope === "queue") {
    return { ok: false, error: "That player is no longer in the waitlist." };
  }

  return { ok: false, error: "That player is no longer in this room." };
}

export function passLeader(
  state: RoomState,
  targetUserId: string,
  actorId: string,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can pass leadership." };
  }
  if (state.leaderId === targetUserId) {
    return { ok: false, error: "That player is already the Leader." };
  }
  if (!state.spots.some((s) => s.occupant?.id === targetUserId)) {
    return { ok: false, error: "Leadership can only be passed to a currently seated member." };
  }
  const next = cloneState(state);
  next.leaderId = targetUserId;
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Leadership passed to <@${targetUserId}>.`
  };
}

export function editChannel(
  state: RoomState,
  newCh: number,
  actorId: string,
  isMod: boolean,
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Leader or a Mod can change the channel." };
  }
  if (!Number.isInteger(newCh) || newCh < 1 || newCh > 99) {
    return { ok: false, error: "Channel must be a whole number from 1 to 99." };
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

export function closeRoom(
  state: RoomState,
  actorId: string,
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
  bumpRevision(next, now, false);
  return { ok: true, state: next, visualChanged: false, reply: "Ended the map queue." };
}

export function expireRoom(state: RoomState, now: number): RoomState {
  const next = cloneState(state);
  next.status = "closed";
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
  const actor = normalizeUser(rawActor);
  const next = cloneState(state);
  let changed = false;
  let visualChanged = false;

  for (const spot of next.spots) {
    if (spot.occupant && spot.occupant.id === actor.id) {
      if (
        spot.occupant.name !== actor.name ||
        spot.occupant.avatar !== actor.avatar ||
        (spot.occupant.ign ?? null) !== (actor.ign ?? null) ||
        (spot.occupant.maplePhotoUrl ?? null) !== (actor.maplePhotoUrl ?? null)
      ) {
        spot.occupant = actor;
        changed = true;
        visualChanged = true;
      }
    }
  }

  for (let i = 0; i < next.queue.length; i++) {
    const entry = next.queue[i]!;
    if (entry.user.id === actor.id) {
      if (
        entry.user.name !== actor.name ||
        entry.user.avatar !== actor.avatar ||
        (entry.user.ign ?? null) !== (actor.ign ?? null) ||
        (entry.user.maplePhotoUrl ?? null) !== (actor.maplePhotoUrl ?? null)
      ) {
        entry.user = actor;
        changed = true;
        if (i < MAX_VISUAL_QUEUE) visualChanged = true;
      }
    }
  }

  if (!changed) return null;
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: "Updated your avatar on this board."
  };
}
