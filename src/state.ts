import type { PresetSpot, QueueEntry, RoomState, UserRef, World } from "./types.ts";
import { MAX_CHANNEL, MAX_QUEUE, MAX_SPOTS, MAX_VISUAL_QUEUE, MAX_VISUAL_SPOT_WAITERS, OFFER_TTL_MS, ROOM_TTL_MS } from "./types.ts";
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
    ...(maplePhotoUrl ? { maplePhotoUrl } : {}),
    ...(user.verified ? { verified: true } : {})
  };
}

function cloneState(state: RoomState): RoomState {
  return {
    ...state,
    spots: state.spots.map((s) => ({
      ...s,
      occupant: s.occupant ? { ...s.occupant } : null,
      pendingOffer: s.pendingOffer
        ? { ...s.pendingOffer, user: { ...s.pendingOffer.user } }
        : null
    })),
    queue: state.queue.map((q) => ({
      ...q,
      user: { ...q.user },
      ...(q.preferredSpots && q.preferredSpots.length > 0
        ? { preferredSpots: [...q.preferredSpots] }
        : {})
    }))
  };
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

function bumpRevision(state: RoomState, now: number, visualChanged: boolean): RoomState {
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

export function isRoomLeader(state: RoomState, userId: string): boolean {
  if (!state.leaderId || state.leaderId !== userId) return false;
  // Leader must still be a current seated member (or first real player in queue / active offer if no real players are seated)
  if (state.spots.some((s) => s.occupant?.id === userId)) return true;
  const anySeated = state.spots.some((s) => s.occupant !== null && !isGuestUserId(s.occupant.id));
  if (anySeated) return false;
  if (state.queue.find((q) => !isGuestUserId(q.user.id))?.user.id === userId) return true;
  return state.spots.some((s) => s.pendingOffer?.user.id === userId);
}

export function canManageRoom(state: RoomState, actorId: string, isMod: boolean): boolean {
  return isMod || isRoomLeader(state, actorId);
}

function formatUserMention(user: { id: string; name?: string; ign?: string | null }): string {
  if (isGuestUserId(user.id)) {
    const label = user.ign || user.name || user.id.replace(/^guest_/, "");
    return `**${label}**`;
  }
  return `<@${user.id}>`;
}

function resolveLeaderName(state: RoomState, leaderId: string | null): string | null {
  if (!leaderId) return null;
  const spotUser = state.spots.find((s) => s.occupant?.id === leaderId)?.occupant;
  if (spotUser) return spotUser.ign || spotUser.name;
  const qUser = state.queue.find((q) => q.user.id === leaderId)?.user;
  if (qUser) return qUser.ign || qUser.name;
  const offerUser = state.spots.find((s) => s.pendingOffer?.user.id === leaderId)?.pendingOffer?.user;
  if (offerUser) return offerUser.ign || offerUser.name;
  return state.leaderName ?? null;
}

function reconcileLeaderOnDeparture(state: RoomState, departedUserId: string): string | null {
  if (state.leaderId !== departedUserId) return null;
  const remaining = state.spots
    .filter((s): s is typeof s & { occupant: UserRef; seatedAt: number } =>
      s.occupant !== null && s.seatedAt !== null && !isGuestUserId(s.occupant.id)
    )
    .sort((a, b) => a.seatedAt - b.seatedAt || a.index - b.index);
  if (remaining[0]) {
    state.leaderId = remaining[0].occupant.id;
    state.leaderName = remaining[0].occupant.ign || remaining[0].occupant.name;
    return state.leaderId;
  }
  const nextQueued = state.queue.find((q) => !isGuestUserId(q.user.id));
  if (nextQueued) {
    state.leaderId = nextQueued.user.id;
    state.leaderName = nextQueued.user.ign || nextQueued.user.name;
    return state.leaderId;
  }
  const offered = state.spots.find(
    (s) => s.pendingOffer !== null && s.pendingOffer !== undefined && !isGuestUserId(s.pendingOffer.user.id)
  );
  if (offered?.pendingOffer) {
    state.leaderId = offered.pendingOffer.user.id;
    state.leaderName = offered.pendingOffer.user.ign || offered.pendingOffer.user.name;
    return state.leaderId;
  }
  state.leaderId = null;
  state.leaderName = null;
  return null;
}

function ensureLeaderWhenSeated(state: RoomState, user: UserRef): void {
  if (isGuestUserId(user.id)) return;
  if (!state.leaderId || !state.spots.some((s) => s.occupant?.id === state.leaderId)) {
    state.leaderId = user.id;
    state.leaderName = user.ign || user.name;
  }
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
  return {
    id: opaqueRoomUserId(state, user.id),
    name: user.ign || user.name,
    avatar: null,
    ...(user.ign ? { ign: user.ign } : {}),
    ...(user.maplePhotoUrl ? { maplePhotoUrl: user.maplePhotoUrl } : {}),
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
    spots: state.spots.map((s) => ({
      index: s.index,
      label: s.label,
      x: s.x,
      y: s.y,
      note: s.note ?? null,
      occupant: s.occupant ? sanitizeWebUser(state, s.occupant) : null,
      seatedAt: s.seatedAt,
      pendingOffer: s.pendingOffer
        ? {
            user: sanitizeWebUser(state, s.pendingOffer.user),
            offeredAt: s.pendingOffer.offeredAt,
            expiresAt: s.pendingOffer.expiresAt
          }
        : null
    })),
    queue: state.queue.map((q) => ({
      user: sanitizeWebUser(state, q.user),
      joinedAt: q.joinedAt,
      ...(q.preferredSpots && q.preferredSpots.length > 0
        ? { preferredSpots: [...q.preferredSpots] }
        : {})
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
  const creator = normalizeUser(input.creator);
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
    spots: spots.map((s, idx) => ({
      index: idx,
      label: sanitizeLabel(s.label, 24) || `Spot ${idx + 1}`,
      x: s.x,
      y: s.y,
      note: sanitizeNote(s.note),
      occupant: idx === 0 ? creator : null,
      seatedAt: idx === 0 ? input.now : null,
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
  const expiredUserIds: string[] = [];
  for (const spot of next.spots) {
    if (spot.pendingOffer && now >= spot.pendingOffer.expiresAt) {
      expiredUserIds.push(spot.pendingOffer.user.id);
      spot.pendingOffer = null;
    }
  }
  for (const uid of expiredUserIds) {
    reconcileLeaderOnDeparture(next, uid);
  }
  bumpRevision(next, now, true);
  return next;
}

export function joinQueue(
  state: RoomState,
  rawUser: UserRef,
  now: number,
  preferredSpots?: number[]
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const user = normalizeUser(rawUser);
  const seated = state.spots.find((s) => s.occupant?.id === user.id);
  if (seated) {
    return { ok: false, error: `You are already on **${seated.index + 1} · ${seated.label}**.` };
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

  const adopted = adoptGuestSeat(state, rawUser, now);
  if (adopted) {
    return adopted;
  }

  const next = cloneState(state);
  if (next.queue.length >= MAX_QUEUE) {
    return { ok: false, error: `Waitlist is full (${MAX_QUEUE}/${MAX_QUEUE}).` };
  }

  const prefs = normalizePreferredSpots(preferredSpots, next.spots.length);
  const beforeVis = visibleQueueSignature(next);
  next.queue.push({
    user,
    joinedAt: now,
    ...(prefs.length > 0 ? { preferredSpots: prefs } : {})
  });
  if (
    !next.leaderId &&
    !next.spots.some((s) => s.occupant !== null && !isGuestUserId(s.occupant.id)) &&
    !isGuestUserId(user.id)
  ) {
    next.leaderId = user.id;
    next.leaderName = user.ign || user.name;
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Joined waitlist at **#${next.queue.length}** (${formatSpotPrefList(prefs, next.spots)}). The Party Leader will bump you when a spot opens.`
  };
}

export function adoptGuestSeat(
  state: RoomState,
  rawActor: UserRef,
  now: number
): MutationResult | null {
  if (state.status !== "active") return null;
  const actor = normalizeUser(rawActor);
  if (!actor.verified || !actor.ign || isGuestUserId(actor.id)) return null;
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
  const seated = next.spots.find((s) => matchesGuest(s.occupant));
  if (seated && seated.occupant) {
    seated.occupant = {
      ...actor,
      maplePhotoUrl: actor.maplePhotoUrl ?? seated.occupant.maplePhotoUrl ?? null
    };
    if (!next.leaderId) {
      next.leaderId = actor.id;
      next.leaderName = actor.ign || actor.name;
    }
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Linked your verified IGN **${actor.ign}** to **${seated.index + 1} · ${seated.label}**.`
    };
  }

  const offered = next.spots.find((s) => matchesGuest(s.pendingOffer?.user));
  if (offered?.pendingOffer) {
    offered.pendingOffer.user = {
      ...actor,
      maplePhotoUrl: actor.maplePhotoUrl ?? offered.pendingOffer.user.maplePhotoUrl ?? null
    };
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Linked your verified IGN **${actor.ign}** to your active offer on **${offered.index + 1} · ${offered.label}**.`
    };
  }

  const qEntry = next.queue.find((q) => matchesGuest(q.user));
  if (qEntry) {
    qEntry.user = {
      ...actor,
      maplePhotoUrl: actor.maplePhotoUrl ?? qEntry.user.maplePhotoUrl ?? null
    };
    if (!next.leaderId && !next.spots.some((s) => s.occupant !== null)) {
      next.leaderId = actor.id;
      next.leaderName = actor.ign || actor.name;
    }
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Linked your verified IGN **${actor.ign}** to your queue spot.`
    };
  }

  return null;
}

export function updateQueuePreference(
  state: RoomState,
  userId: string,
  preferredSpots: number[],
  now: number
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  const qIdx = state.queue.findIndex((q) => q.user.id === userId);
  if (qIdx === -1) {
    return { ok: false, error: "You are not currently in the waitlist." };
  }
  const next = cloneState(state);
  const prefs = normalizePreferredSpots(preferredSpots, next.spots.length);
  const entry = next.queue[qIdx]!;
  const prevKey = (entry.preferredSpots ?? []).join(",");
  const nextKey = prefs.join(",");
  if (prevKey === nextKey) {
    return {
      ok: true,
      state: next,
      visualChanged: false,
      reply: `Your waitlist preference is already set to ${formatSpotPrefList(prefs, next.spots)}.`
    };
  }
  const beforeVis = visibleQueueSignature(state);
  if (prefs.length > 0) {
    entry.preferredSpots = prefs;
  } else {
    delete entry.preferredSpots;
  }
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Updated your waitlist spot preference to ${formatSpotPrefList(prefs, next.spots)} (still **#${qIdx + 1}** in queue).`
  };
}

export function offerSpot(
  state: RoomState,
  spotIndex: number,
  actorId: string,
  isMod: boolean,
  now: number,
  targetUserId?: string
): StateOutcome {
  if (state.status !== "active") {
    return { ok: false, error: "This map queue is already closed." };
  }
  if (!canManageRoom(state, actorId, isMod)) {
    return { ok: false, error: "Only the Party Leader or a Mod can bump players into spots." };
  }
  const spot = state.spots[spotIndex];
  if (!spot) return { ok: false, error: "That platform no longer exists." };
  if (spot.occupant) {
    return { ok: false, error: `**${spot.index + 1} · ${spot.label}** is already taken.` };
  }
  if (spot.pendingOffer && now < spot.pendingOffer.expiresAt) {
    return {
      ok: false,
      error: `**${spot.index + 1} · ${spot.label}** is already offered to <@${spot.pendingOffer.user.id}>.`
    };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  if (next.queue.length === 0) {
    return { ok: false, error: "Waitlist is empty — no one to offer this spot to." };
  }

  const qIdx = targetUserId
    ? next.queue.findIndex((q) => q.user.id === targetUserId)
    : next.queue.findIndex(
        (q) => !q.preferredSpots || q.preferredSpots.length === 0 || q.preferredSpots.includes(spotIndex)
      );
  if (qIdx === -1) {
    return {
      ok: false,
      error: targetUserId
        ? "That player is no longer in the waitlist."
        : `No one in the waitlist is queued for **${nextSpot.index + 1} · ${nextSpot.label}** — use **Move / Assign** to offer someone manually.`
    };
  }

  const [entry] = next.queue.splice(qIdx, 1);
  if (!entry) return { ok: false, error: "Waitlist is empty." };

  // Non-Discord in-game guests cannot click Discord's Claim button, so seat them immediately without a Discord ping
  if (isGuestUserId(entry.user.id)) {
    nextSpot.pendingOffer = null;
    nextSpot.occupant = entry.user;
    nextSpot.seatedAt = now;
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
    expiresAt
  };
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Offered **${nextSpot.index + 1} · ${nextSpot.label}** to <@${entry.user.id}> (3 min to claim).`,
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
  if (spot.occupant) {
    return { ok: false, error: `**${spot.index + 1} · ${spot.label}** is already occupied.` };
  }
  const offer = spot.pendingOffer;
  if (!offer) {
    return { ok: false, error: `No active spot offer on **${spot.index + 1} · ${spot.label}**.` };
  }
  if (now >= offer.expiresAt) {
    return { ok: false, error: "That spot offer has expired." };
  }

  const actor = normalizeUser(rawActor);
  const isOfferedUser = offer.user.id === actor.id;
  if (!isOfferedUser && !canManageRoom(state, actor.id, isMod)) {
    return {
      ok: false,
      error: `This spot is reserved for <@${offer.user.id}> to claim.`
    };
  }

  const next = cloneState(state);
  const nextSpot = next.spots[spotIndex]!;
  const seatedUser = isOfferedUser ? actor : offer.user;
  nextSpot.pendingOffer = null;
  nextSpot.occupant = seatedUser;
  nextSpot.seatedAt = now;
  ensureLeaderWhenSeated(next, seatedUser);
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: isOfferedUser
      ? `Claimed **${nextSpot.index + 1} · ${nextSpot.label}**! Good luck grinding.`
      : `Seated <@${seatedUser.id}> on **${nextSpot.index + 1} · ${nextSpot.label}**.`
  };
}

export function seatOrMoveUser(
  state: RoomState,
  targetUserId: string,
  targetSpotIndex: number,
  actorId: string,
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
    if (dest.pendingOffer && now < dest.pendingOffer.expiresAt) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** has a pending offer for <@${dest.pendingOffer.user.id}>. Remove it first.`
      };
    }
    const displaced = dest.occupant;
    const displacedSeatedAt = dest.seatedAt;
    dest.occupant = fromSpot.occupant;
    dest.seatedAt = fromSpot.seatedAt;
    dest.pendingOffer = null;
    fromSpot.occupant = displaced;
    fromSpot.seatedAt = displacedSeatedAt;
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

  // Case 2: Target currently holds a pending offer -> force-seat directly on dest
  const offerSpotRow = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  if (offerSpotRow?.pendingOffer) {
    if (dest.occupant) {
      return { ok: false, error: `**${dest.index + 1} · ${dest.label}** is already occupied.` };
    }
    if (dest.index !== offerSpotRow.index && dest.pendingOffer && now < dest.pendingOffer.expiresAt) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** already has a pending offer.`
      };
    }
    const offeredUser = offerSpotRow.pendingOffer.user;
    offerSpotRow.pendingOffer = null;
    dest.pendingOffer = null;
    dest.occupant = offeredUser;
    dest.seatedAt = now;
    ensureLeaderWhenSeated(next, offeredUser);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: `Seated <@${offeredUser.id}> on **${dest.index + 1} · ${dest.label}**.`
    };
  }

  // Case 3: Target is in the waitlist -> directly force-seat (skip claim) and ping
  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  if (qIdx !== -1) {
    if (dest.occupant) {
      return { ok: false, error: `**${dest.index + 1} · ${dest.label}** is already occupied.` };
    }
    if (dest.pendingOffer && now < dest.pendingOffer.expiresAt) {
      return {
        ok: false,
        error: `**${dest.index + 1} · ${dest.label}** already has a pending offer for <@${dest.pendingOffer.user.id}>.`
      };
    }
    const [entry] = next.queue.splice(qIdx, 1);
    if (!entry) return { ok: false, error: "That player is no longer in the waitlist." };
    dest.pendingOffer = null;
    dest.occupant = entry.user;
    dest.seatedAt = now;
    ensureLeaderWhenSeated(next, entry.user);
    bumpRevision(next, now, true);
    const isGuest = isGuestUserId(entry.user.id);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: isGuest
        ? `Seated ${formatUserMention(entry.user)} (in-game) on **${dest.index + 1} · ${dest.label}**.`
        : `Seated <@${entry.user.id}> directly on **${dest.index + 1} · ${dest.label}**.`,
      ...(isGuest
        ? {}
        : {
            promoted: {
              user: entry.user,
              spotIndex: dest.index,
              spotLabel: `${dest.index + 1} · ${dest.label}`
            }
          })
    };
  }

  return { ok: false, error: "That player is no longer in this room." };
}

export function addGuestPlayer(
  state: RoomState,
  rawGuest: UserRef,
  spotIndex: number | null,
  actorId: string,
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
  const guest = normalizeUser(rawGuest);
  const ignLower = (guest.ign || guest.name).toLowerCase();
  const matchesUser = (u: UserRef | null | undefined): boolean =>
    Boolean(u && (u.id === guest.id || (u.ign && u.ign.toLowerCase() === ignLower)));

  const alreadySeated = state.spots.find((s) => matchesUser(s.occupant));
  if (alreadySeated) {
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
  if (qIdx !== -1) {
    return {
      ok: false,
      error: `**${guest.ign || guest.name}** is already **#${qIdx + 1}** in the waitlist.`
    };
  }

  const next = cloneState(state);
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
  const visualChanged = beforeVis !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: `Added **${guest.ign || guest.name}** (in-game) to waitlist at **#${next.queue.length}** (${formatSpotPrefList(prefs, next.spots)}).`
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

  const offered = next.spots.find((s) => s.pendingOffer?.user.id === userId);
  if (offered) {
    offered.pendingOffer = null;
    const newLeader = reconcileLeaderOnDeparture(next, userId);
    bumpRevision(next, now, true);
    return {
      ok: true,
      state: next,
      visualChanged: true,
      reply: newLeader
        ? `Passed on **${offered.index + 1} · ${offered.label}**. Leadership passed to <@${newLeader}>.`
        : `Passed on **${offered.index + 1} · ${offered.label}** and left the queue.`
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
      const removedLabel = formatUserMention(seated.occupant!);
      seated.occupant = null;
      seated.seatedAt = null;
      const newLeader = reconcileLeaderOnDeparture(next, targetUserId);
      bumpRevision(next, now, true);
      return {
        ok: true,
        state: next,
        visualChanged: true,
        reply: newLeader
          ? `Removed ${removedLabel} from **${seated.index + 1} · ${seated.label}**. Leadership passed to <@${newLeader}>.`
          : `Removed ${removedLabel} from **${seated.index + 1} · ${seated.label}**.`
      };
    }
    const offered = next.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
    if (offered) {
      offered.pendingOffer = null;
      const newLeader = reconcileLeaderOnDeparture(next, targetUserId);
      bumpRevision(next, now, true);
      return {
        ok: true,
        state: next,
        visualChanged: true,
        reply: newLeader
          ? `Cancelled <@${targetUserId}>'s offer on **${offered.index + 1} · ${offered.label}**. Leadership passed to <@${newLeader}>.`
          : `Cancelled <@${targetUserId}>'s offer on **${offered.index + 1} · ${offered.label}**.`
      };
    }
    if (scope === "seat") {
      return { ok: false, error: "That player is no longer seated or offered a platform." };
    }
  }

  const qIdx = next.queue.findIndex((q) => q.user.id === targetUserId);
  if (qIdx !== -1) {
    const beforeVis = visibleQueueSignature(next);
    const [removedEntry] = next.queue.splice(qIdx, 1);
    const removedLabel = removedEntry ? formatUserMention(removedEntry.user) : `<@${targetUserId}>`;
    const newLeader = reconcileLeaderOnDeparture(next, targetUserId);
    const visualChanged = beforeVis !== visibleQueueSignature(next) || newLeader !== null;
    bumpRevision(next, now, visualChanged);
    return {
      ok: true,
      state: next,
      visualChanged,
      reply: newLeader
        ? `Removed ${removedLabel} from the waitlist. Leadership passed to <@${newLeader}>.`
        : `Removed ${removedLabel} from the waitlist.`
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
  if (isGuestUserId(targetUserId)) {
    return { ok: false, error: "Leadership can only be passed to a Discord server member." };
  }
  if (!state.spots.some((s) => s.occupant?.id === targetUserId)) {
    return { ok: false, error: "Leadership can only be passed to a currently seated member." };
  }
  const next = cloneState(state);
  next.leaderId = targetUserId;
  next.leaderName = resolveLeaderName(next, targetUserId);
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `Leadership passed to **${next.leaderName ?? targetUserId}**.`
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
  if (!isMod) {
    return { ok: false, error: "Only Discord Admins / Mods can claim Party Leader." };
  }
  const actor = normalizeUser(rawActor);
  const displayName = actor.ign || actor.name;
  if (state.leaderId === actor.id && state.leaderName === displayName) {
    return { ok: false, error: "You are already the Party Leader." };
  }
  const next = cloneState(state);
  next.leaderId = actor.id;
  next.leaderName = displayName;
  bumpRevision(next, now, true);
  return {
    ok: true,
    state: next,
    visualChanged: true,
    reply: `You are now Party Leader (**${displayName}**).`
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
  actorId: string,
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
        error: `Move or remove <@${removed.occupant.id}> off **Spot ${removed.index + 1}** before reducing the map to ${bounded.length} spots.`
      };
    }
    if (removed.pendingOffer) {
      return {
        ok: false,
        error: `Cancel <@${removed.pendingOffer.user.id}>'s offer on **Spot ${removed.index + 1}** before reducing the map to ${bounded.length} spots.`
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
      pendingOffer: prev?.pendingOffer ?? null
    };
  });
  for (const entry of next.queue) {
    const filtered = normalizePreferredSpots(entry.preferredSpots, next.spots.length);
    if (filtered.length > 0) {
      entry.preferredSpots = filtered;
    } else {
      delete entry.preferredSpots;
    }
  }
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
        (spot.occupant.maplePhotoUrl ?? null) !== (actor.maplePhotoUrl ?? null) ||
        Boolean(spot.occupant.verified) !== Boolean(actor.verified)
      ) {
        spot.occupant = actor;
        changed = true;
        visualChanged = true;
      }
    }
    if (spot.pendingOffer && spot.pendingOffer.user.id === actor.id) {
      const pu = spot.pendingOffer.user;
      if (
        pu.name !== actor.name ||
        pu.avatar !== actor.avatar ||
        (pu.ign ?? null) !== (actor.ign ?? null) ||
        (pu.maplePhotoUrl ?? null) !== (actor.maplePhotoUrl ?? null) ||
        Boolean(pu.verified) !== Boolean(actor.verified)
      ) {
        spot.pendingOffer.user = actor;
        changed = true;
        visualChanged = true;
      }
    }
  }

  for (const entry of next.queue) {
    if (entry.user.id === actor.id) {
      if (
        entry.user.name !== actor.name ||
        entry.user.avatar !== actor.avatar ||
        (entry.user.ign ?? null) !== (actor.ign ?? null) ||
        (entry.user.maplePhotoUrl ?? null) !== (actor.maplePhotoUrl ?? null) ||
        Boolean(entry.user.verified) !== Boolean(actor.verified)
      ) {
        entry.user = actor;
        changed = true;
      }
    }
  }

  if (next.leaderId === actor.id) {
    const newLeaderName = actor.ign || actor.name;
    if (next.leaderName !== newLeaderName) {
      next.leaderName = newLeaderName;
      changed = true;
    }
  }

  if (!changed) return null;
  visualChanged ||= visibleQueueSignature(state) !== visibleQueueSignature(next);
  bumpRevision(next, now, visualChanged);
  return {
    ok: true,
    state: next,
    visualChanged,
    reply: "Updated your avatar on this board."
  };
}
