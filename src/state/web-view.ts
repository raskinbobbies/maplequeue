import { isAllowedClassicRankPhotoUrl } from "../classicrank.ts";
import { isGuestUserId } from "../discord-security.ts";
import type {
  RoomState,
  UserRef
} from "../types.ts";
import { isIgnUserId, normalizeLevel } from "./identity.ts";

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
    ...(state.managerVersion ? { managerVersion: state.managerVersion } : {}),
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
      ...(s.coverRequestedAt != null ? { coverRequestedAt: s.coverRequestedAt } : {}),
      pendingOffer: s.pendingOffer
        ? {
            user: sanitizeWebUser(state, s.pendingOffer.user),
            offeredAt: s.pendingOffer.offeredAt,
            expiresAt: s.pendingOffer.expiresAt,
            ...(s.pendingOffer.availableAt ? { availableAt: s.pendingOffer.availableAt } : {}),
            ...(s.pendingOffer.trainMinutes ? { trainMinutes: s.pendingOffer.trainMinutes } : {})
          }
        : null
    })),
    queue: state.queue.map((q) => ({
      user: sanitizeWebUser(state, q.user),
      joinedAt: q.joinedAt,
      ...(q.availableAt ? { availableAt: q.availableAt } : {}),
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
