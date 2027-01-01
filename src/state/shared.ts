import {
  MAX_SPOT_HISTORY,
  MAX_VISUAL_QUEUE,
  MAX_VISUAL_SPOT_WAITERS,
  ROOM_TTL_MS,
  type PendingOffer,
  type QueueEntry,
  type RoomState,
  type Spot,
  type SpotHistoryReason,
  type UserRef
} from "../types.ts";
import { syncLeader } from "./identity.ts";

export interface MutationResult {
  ok: true;
  state: RoomState;
  visualChanged: boolean;
  reply: string;
  promoted?: { user: UserRef; spotIndex: number; spotLabel: string; offerExpiresAt?: number | null };
  coverRequest?: {
    spotIndex: number;
    spotLabel: string;
    requesterName: string;
    isOpen: boolean;
    leavingAt: number | null;
    requestedAt: number;
  };
}

export interface MutationError {
  ok: false;
  error: string;
}

export type StateOutcome = MutationResult | MutationError;

export function offerExpired(offer: PendingOffer, now: number): boolean {
  return offer.expiresAt !== null && now >= offer.expiresAt;
}

export function cloneState(state: RoomState): RoomState {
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
export function recordSpotStint(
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

/** "Any other spot" from someone who has lost their seat is just "Any". */
function releaseUnseatedWaiters(state: RoomState): void {
  for (const entry of state.queue) {
    if (!entry.anyOtherSpot || state.spots.some((s) => s.occupant?.id === entry.user.id)) continue;
    delete entry.anyOtherSpot;
    delete entry.preferredSpots;
  }
}

export function bumpRevision(state: RoomState, now: number, visualChanged: boolean): RoomState {
  releaseUnseatedWaiters(state);
  syncLeader(state);
  state.revision += 1;
  if (visualChanged) state.visualRevision += 1;
  state.updatedAt = now;
  state.expiresAt = now + ROOM_TTL_MS;
  return state;
}

export interface RankedWaiter {
  /** 1-based position among eligible players on this platform, or in the Any list. */
  rank: number;
  entry: QueueEntry;
}

/** Keep platform ranks identical in the board, map and automatic offers. */
export function eligibleWaiters(state: RoomState, spotIndex: number) {
  const occupant = state.spots[spotIndex]?.occupant;
  return state.queue.filter(entry => entry.user.id !== occupant?.id &&
    (!entry.preferredSpots?.length || entry.preferredSpots.includes(spotIndex)));
}

// Rank includes everyone waiting. Only automatic next-player choices skip a later start.
export function firstReadyWaiter(state: RoomState, spotIndex: number, now: number) {
  return eligibleWaiters(state, spotIndex).find(entry => !entry.availableAt || entry.availableAt <= now);
}

export function selectVisibleWaiters(state: RoomState): {
  dock: RankedWaiter[];
  dockOverflow: number;
  spotWaiters: RankedWaiter[][];
} {
  const ranked = (entry: QueueEntry, index: number) => ({ rank: index + 1, entry });
  const any = state.queue.filter(entry => !entry.preferredSpots?.length).map(ranked);
  const spotWaiters = state.spots.map(spot => eligibleWaiters(state, spot.index).map(ranked));
  const dock = any.slice(0, MAX_VISUAL_QUEUE);
  return { dock, dockOverflow: any.length - dock.length, spotWaiters };
}

export function visibleQueueSignature(state: RoomState): string {
  const { dock, dockOverflow, spotWaiters } = selectVisibleWaiters(state);
  const key = ({ rank, entry: { user } }: RankedWaiter) =>
    [rank, user.id, user.avatar, user.maplePhotoUrl, user.ign, user.name, Boolean(user.verified)].join(":");
  return JSON.stringify([
    dock.map(key),
    dockOverflow,
    spotWaiters.map((list) => [list.slice(0, MAX_VISUAL_SPOT_WAITERS).map(key), list.length])
  ]);
}
