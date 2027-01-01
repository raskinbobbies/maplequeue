import { IGN_RE, lookupClassicRankCharacter } from "./classicrank.ts";
import { sanitizeLabel, sanitizeNote } from "./discord-security.ts";
import type { RoomCommand } from "./room-do.ts";
import { canManageRoom, resolveRealRoomUserId } from "./state.ts";
import { MAX_CHANNEL, MAX_ETA_MINUTES, type Env, type PresetSpot, type RoomState, type UserRef } from "./types.ts";
import { resolveLeaderTarget, type IgnLookup } from "./web-auth.ts";

export interface WebActionBody {
  managerCode?: string;
  action?: string;
  actor?: {
    id?: string;
    ign?: string;
    name?: string;
    maplePhotoUrl?: string | null;
    level?: number | null;
    verifiedToken?: string | null;
  };
  preferredSpots?: number[];
  trainMinutes?: number | null;
  availableAt?: number | null;
  expectedNext?: string;
  allowOccupied?: boolean;
  allowEarly?: boolean;
  spotIndex?: number | null;
  targetUserId?: string;
  anchorUserId?: string;
  position?: unknown;
  keepSeat?: unknown;
  queueOnly?: unknown;
  mergePrefs?: unknown;
  /** What `leave` / `remove` drops; everything when omitted. */
  scope?: unknown;
  targetIgn?: unknown;
  guest?: { ign?: string; world?: string; maplePhotoUrl?: string | null; level?: number | null };
  newCh?: number;
  spots?: PresetSpot[];
  minutes?: number | null;
  expectedOccupantId?: unknown;
  expectedFromSpot?: unknown;
  verifiedToken?: string | null;
}

/** Only real numbers: coercion would accept blanks, booleans and empty arrays. */
export function hasInvalidCoords(spots: ReadonlyArray<{ x?: unknown; y?: unknown } | null>): boolean {
  return spots.some((s) =>
    [s?.x, s?.y].some((v) => typeof v !== "number" || !Number.isFinite(v))
  );
}

/** Parses an optional `trainMinutes` field (`undefined` = omitted, `null` or `0` = clear, `1..MAX_ETA_MINUTES` = minutes). */
export function parseTrainMinutes(
  raw: unknown
): { ok: true; value: number | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === 0) return { ok: true, value: null };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_ETA_MINUTES) {
    return { ok: true, value: raw };
  }
  return { ok: false, error: `Training duration must be 1–${MAX_ETA_MINUTES} minutes.` };
}

export type BuiltWebActionCommand =
  | { ok: true; cmd: RoomCommand }
  | { ok: false; status: number; error: string };

/** Parses and validates a `POST /api/web/rooms/:code/action` payload into a `RoomCommand`. */
export async function buildWebActionCommand(params: {
  env: Env;
  state: RoomState;
  body: WebActionBody;
  actor: UserRef;
  authActor: UserRef;
  isMod: boolean;
  interactionId: string;
  scope?: "all" | "seat" | "queue" | "offer";
  lookupIgn: IgnLookup;
}): Promise<BuiltWebActionCommand> {
  const { env, state, body, actor, authActor, isMod, interactionId, scope, lookupIgn } = params;

  const now = Date.now();
  let { availableAt } = body;
  if (availableAt != null && (!Number.isSafeInteger(availableAt) || availableAt < now - 60_000 ||
      availableAt > now + 25 * 60 * 60_000)) {
    return { ok: false, status: 400, error: "Choose a start time within the next day." };
  }

  // A selected minute may have arrived during an IGN lookup or in transit.
  if (availableAt != null && availableAt <= now) availableAt = null;

  switch (body.action) {
    case "adopt_guest":
      if (!actor.verified) {
        return {
          ok: false,
          status: 403,
          error: "Verify your IGN first to claim an in-game guest seat."
        };
      }
      return {
        ok: true,
        cmd: {
          type: "adopt_guest",
          interactionId,
          roomId: state.roomId,
          actor
        }
      };

    case "join": {
      const parsed = parseTrainMinutes(body.trainMinutes);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      return {
        ok: true,
        cmd: {
          type: "join",
          interactionId,
          roomId: state.roomId,
          actor,
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : undefined,
          ...(availableAt !== undefined ? { availableAt } : {}),
          ...(parsed.value !== undefined ? { trainMinutes: parsed.value } : {})
        }
      };
    }

    case "set_pref": {
      const parsed = parseTrainMinutes(body.trainMinutes);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      return {
        ok: true,
        cmd: {
          type: "set_pref",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          preferredSpots: Array.isArray(body.preferredSpots)
            ? body.preferredSpots
            : parsed.value !== undefined || availableAt !== undefined
              ? undefined
              : [],
          ...(availableAt !== undefined ? { availableAt } : {}),
          ...(parsed.value !== undefined ? { trainMinutes: parsed.value } : {})
        }
      };
    }

    case "set_guest_train": {
      const parsed = parseTrainMinutes(body.trainMinutes);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      if ((parsed.value === undefined && availableAt === undefined) || typeof body.targetUserId !== "string" || !body.targetUserId) {
        return { ok: false, status: 400, error: "Choose a guest and training duration." };
      }
      return {
        ok: true,
        cmd: {
          type: "set_guest_train",
          interactionId,
          roomId: state.roomId,
          targetUserId: body.targetUserId,
          trainMinutes: parsed.value,
          ...(availableAt !== undefined ? { availableAt } : {}),
          actor: authActor,
          isMod
        }
      };
    }

    case "reorder_queue": {
      const position = body.position === "before" || body.position === "after" ? body.position : null;
      if (!body.targetUserId || !body.anchorUserId || !position) {
        return { ok: false, status: 400, error: "Invalid reorder request." };
      }
      return {
        ok: true,
        cmd: {
          type: "reorder_queue",
          interactionId,
          roomId: state.roomId,
          targetUserId: resolveRealRoomUserId(state, body.targetUserId),
          anchorUserId: resolveRealRoomUserId(state, body.anchorUserId),
          position,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "leave":
      return {
        ok: true,
        cmd: {
          type: "leave",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          actor: authActor,
          scope
        }
      };

    case "fill":
      if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
        return { ok: false, status: 400, error: "Invalid spot index." };
      }
      return {
        ok: true,
        cmd: {
          type: "fill",
          allowEarly: body.allowEarly === true,
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          ...(typeof body.expectedNext === "string" && body.expectedNext
            ? { expectedNext: body.expectedNext, allowOccupied: body.allowOccupied === true }
            : { targetUserId: body.targetUserId ? resolveRealRoomUserId(state, body.targetUserId) : undefined }),
          actor: authActor,
          isMod
        }
      };

    case "claim":
      if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
        return { ok: false, status: 400, error: "Invalid spot index." };
      }
      return {
        ok: true,
        cmd: {
          type: "claim",
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          // The session's own identity: a token for another character must never take the seat
          actor,
          isMod
        }
      };

    case "request_cover":
      if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
        return { ok: false, status: 400, error: "Invalid spot index." };
      }
      return {
        ok: true,
        cmd: {
          type: "request_cover",
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          actor
        }
      };

    case "seat_self":
      if (typeof body.spotIndex !== "number" || !Number.isInteger(body.spotIndex)) {
        return { ok: false, status: 400, error: "Invalid spot index." };
      }
      return { ok: true, cmd: { type: "seat_self", interactionId, roomId: state.roomId,
        spotIndex: body.spotIndex, actor, isMod } };

    case "claim_leader":
      return {
        ok: true,
        cmd: {
          type: "claim_leader",
          interactionId,
          roomId: state.roomId,
          actor: authActor,
          isMod
        }
      };

    case "seat_replace":
    case "seat_move": {
      if (
        typeof body.spotIndex !== "number" ||
        !Number.isInteger(body.spotIndex) ||
        typeof body.targetUserId !== "string" || !body.targetUserId
      ) {
        return { ok: false, status: 400, error: "Invalid move request." };
      }
      let replacement;
      if (body.action === "seat_replace") {
        if (typeof body.expectedFromSpot !== "number" || !Number.isInteger(body.expectedFromSpot) ||
            typeof body.expectedOccupantId !== "string" || !body.expectedOccupantId.trim()) {
          return { ok: false, status: 400, error: "Choose the player and occupied spot to replace." };
        }
        replacement = {
          fromSpot: body.expectedFromSpot,
          occupantId: resolveRealRoomUserId(state, body.expectedOccupantId)
        };
      }
      return {
        ok: true,
        cmd: {
          type: "seat_move",
          allowEarly: body.allowEarly === true,
          replacement,
          interactionId,
          roomId: state.roomId,
          spotIndex: body.spotIndex,
          targetUserId: resolveRealRoomUserId(state, body.targetUserId),
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "replace_guest":
    case "add_guest": {
      const spotIndex = typeof body.spotIndex === "number" && Number.isInteger(body.spotIndex)
        ? body.spotIndex : null;
      let replaceOccupantId: string | undefined;
      if (body.action === "replace_guest") {
        if (spotIndex === null || typeof body.expectedOccupantId !== "string" || !body.expectedOccupantId.trim()) {
          return { ok: false, status: 400, error: "Choose the seated player to replace." };
        }
        replaceOccupantId = resolveRealRoomUserId(state, body.expectedOccupantId);
      }
      const parsed = parseTrainMinutes(body.trainMinutes);
      if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
      const rawIgn = String(body.guest?.ign ?? "").trim();
      if (!IGN_RE.test(rawIgn)) {
        return { ok: false, status: 400, error: "IGN must be 2–13 letters or numbers." };
      }
      let photoUrl = body.guest?.maplePhotoUrl ?? null;
      let level = typeof body.guest?.level === "number" ? body.guest.level : null;
      let resolvedIgn = rawIgn;
      if (!photoUrl || level == null) {
        const lookup = await lookupClassicRankCharacter(rawIgn, state.world, fetch, env.CLASSICRANK_API_KEY);
        if (lookup.ok) {
          resolvedIgn = lookup.character.ign;
          photoUrl = photoUrl ?? lookup.character.photoUrl;
          level = level ?? lookup.character.level;
        }
      }
      return {
        ok: true,
        cmd: {
          type: "add_guest",
          replaceOccupantId,
          ...(spotIndex === null && availableAt != null ? { availableAt } : {}),
          ...(parsed.value != null ? { trainMinutes: parsed.value } : {}),
          interactionId,
          roomId: state.roomId,
          guest: {
            id: `guest_${resolvedIgn.toLowerCase()}`,
            name: resolvedIgn,
            avatar: null,
            ign: resolvedIgn,
            maplePhotoUrl: photoUrl,
            ...(level != null ? { level } : {})
          },
          spotIndex,
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : undefined,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "remove":
      if (!body.targetUserId) {
        return { ok: false, status: 400, error: "Missing target user." };
      }
      return {
        ok: true,
        cmd: {
          type: "remove",
          interactionId,
          roomId: state.roomId,
          targetUserId: resolveRealRoomUserId(state, body.targetUserId),
          scope,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "pass_leader": {
      const targetIgn =
        body.targetIgn === undefined ? undefined : String(body.targetIgn).trim();
      if (targetIgn !== undefined && !IGN_RE.test(targetIgn)) {
        return { ok: false, status: 400, error: "IGN must be 2–13 letters or numbers." };
      }
      if (targetIgn === undefined && !body.targetUserId) {
        return { ok: false, status: 400, error: "Missing target leader." };
      }
      // No outbound lookups for callers who cannot pass Leadership anyway
      if (!canManageRoom(state, authActor, isMod)) {
        return { ok: false, status: 403, error: "Only the Leader or a Mod can pass leadership." };
      }
      const target = await resolveLeaderTarget(
        env,
        state,
        targetIgn !== undefined ? { ign: targetIgn } : { userId: body.targetUserId! },
        lookupIgn
      );
      if ("error" in target) {
        return { ok: false, status: 400, error: target.error };
      }
      return {
        ok: true,
        cmd: {
          type: "pass_leader",
          interactionId,
          roomId: state.roomId,
          ...target,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "cancel_leader_claim":
      return {
        ok: true,
        cmd: {
          type: "cancel_leader_claim",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "move_to_queue":
      if (!body.targetUserId) {
        return { ok: false, status: 400, error: "Missing target user." };
      }
      return {
        ok: true,
        cmd: {
          type: "move_to_queue",
          interactionId,
          roomId: state.roomId,
          targetUserId: resolveRealRoomUserId(state, body.targetUserId),
          preferredSpots: Array.isArray(body.preferredSpots) ? body.preferredSpots : undefined,
          ...(body.keepSeat === true ? { keepSeat: true } : {}),
          ...(body.queueOnly === true ? { queueOnly: true } : {}),
          ...(body.mergePrefs === true ? { mergePrefs: true } : {}),
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "step_down_leader":
      return {
        ok: true,
        cmd: {
          type: "step_down_leader",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "edit_ch": {
      const newCh = Number(body.newCh);
      if (!Number.isInteger(newCh) || newCh < 1 || newCh > MAX_CHANNEL) {
        return { ok: false, status: 400, error: `Channel must be 1–${MAX_CHANNEL}.` };
      }
      return {
        ok: true,
        cmd: {
          type: "edit_ch",
          interactionId,
          roomId: state.roomId,
          newCh,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "edit_spots":
      if (!Array.isArray(body.spots) || body.spots.length === 0) {
        return { ok: false, status: 400, error: "Provide 1–8 spots." };
      }
      if (hasInvalidCoords(body.spots)) {
        return { ok: false, status: 400, error: "Invalid spot coordinates." };
      }
      return {
        ok: true,
        cmd: {
          type: "edit_spots",
          interactionId,
          roomId: state.roomId,
          spots: body.spots.map((s, idx) => ({
            label: sanitizeLabel(String(s.label ?? ""), 24) || `Spot ${idx + 1}`,
            x: Math.max(0.05, Math.min(0.95, Number(s.x))),
            y: Math.max(0.05, Math.min(0.95, Number(s.y))),
            ...(typeof s.note === "string" || s.note === null
              ? { note: sanitizeNote(s.note) }
              : {})
          })),
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "set_eta": {
      const { spotIndex, minutes } = body;
      if (typeof spotIndex !== "number" || !Number.isInteger(spotIndex)) {
        return { ok: false, status: 400, error: "Missing or invalid spot." };
      }
      if (
        minutes !== null &&
        !(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_ETA_MINUTES)
      ) {
        return {
          ok: false,
          status: 400,
          error: `Leave time must be 1–${MAX_ETA_MINUTES} minutes (or clear).`
        };
      }
      const rawExpected = body.expectedOccupantId ?? undefined;
      const expectedOccupantId = typeof rawExpected === "string" ? rawExpected.trim() : undefined;
      if (rawExpected !== undefined && !expectedOccupantId) {
        return { ok: false, status: 400, error: "Invalid expected occupant." };
      }
      return {
        ok: true,
        cmd: {
          type: "set_eta",
          interactionId,
          roomId: state.roomId,
          spotIndex,
          minutes,
          ...(expectedOccupantId ? { expectedOccupantId } : {}),
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };
    }

    case "reopen":
      return {
        ok: true,
        cmd: {
          type: "reopen",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    case "close":
      return {
        ok: true,
        cmd: {
          type: "close",
          interactionId,
          roomId: state.roomId,
          actorId: actor.id,
          actor: authActor,
          isMod
        }
      };

    default:
      return { ok: false, status: 400, error: "Unsupported action." };
  }
}
