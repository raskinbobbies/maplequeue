export {
  actorUserId,
  canManageRoom,
  findVerifiedTwin,
  ignLeaderId,
  isIgnUserId,
  isLeaderPlayer,
  isRoomLeader,
  listKnownPlayers,
  sameVerifiedUser,
  syncLeader,
  withProof,
  type LeaderActor
} from "./state/identity.ts";
export {
  normalizePreferredSpots,
  selectVisibleWaiters,
  type MutationError,
  type MutationResult,
  type RankedWaiter,
  type StateOutcome
} from "./state/shared.ts";
export {
  ensureRoomAliases,
  opaqueRoomUserId,
  resolveRealRoomUserId,
  serializeRoomForWeb
} from "./state/web-view.ts";
export {
  addGuestPlayer,
  adoptGuestSeat,
  formatTrainDuration,
  joinQueue,
  moveToQueue,
  NO_OTHER_SPOTS_ERROR,
  normalizeTrainMinutes,
  OWN_SPOT_ONLY_ERROR,
  reorderQueue,
  updateQueuePreference
} from "./state/queue-ops.ts";
export {
  claimSpot,
  COVER_COOLDOWN_PREFIX,
  COVER_NOT_LINKED_ERROR,
  COVER_OFFER_ACTIVE_ERROR,
  ETA_FORBIDDEN_ERROR,
  ETA_STALE_ERROR,
  expirePendingOffers,
  formatLeavingIn,
  leaveRoom,
  offerSpot,
  removeUser,
  requestCover,
  seatOrMoveUser,
  setSpotEta,
  type LeaveScope
} from "./state/seat-ops.ts";
export {
  cancelLeaderClaim,
  claimLeader,
  expirePendingLeaderClaim,
  LEADER_CLAIM_ALREADY_LEADER_ERROR,
  LEADER_CLAIM_CANCEL_FORBIDDEN_ERROR,
  LEADER_CLAIM_COOLDOWN_ERROR,
  LEADER_CLAIM_JOIN_ERROR,
  LEADER_CLAIM_NONE_ERROR,
  LEADER_CLAIM_OWN_PENDING_ERROR,
  LEADER_CLAIM_PENDING_ERROR,
  LEADER_CLAIM_SEATED_ERROR,
  leaderClaimBlocker,
  passLeader,
  stepDownLeader
} from "./state/leadership.ts";
export {
  buildDiscordWebRoomCode,
  closeRoom,
  createRoom,
  editChannel,
  editSpots,
  expireRoom,
  generateDiscordRoomCode,
  generatePublicSalt,
  generateWebRoomCode,
  isStaleDiscordCode,
  refreshUserInRoom,
  REOPEN_FORBIDDEN_ERROR,
  reopenRoom,
  ROOM_CODE_ATTEMPTS,
  type CreateRoomInput
} from "./state/room-ops.ts";
