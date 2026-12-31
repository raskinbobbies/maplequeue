import { signHmacJsonToken, verifyHmacJsonToken } from "./tokens.ts";
import { canManageRoom } from "./state.ts";
import type { RoomState, UserRef } from "./types.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";

export const managerActions = new Set([
  "add_guest", "replace_guest", "remove", "reorder_queue", "move_to_queue", "fill", "claim",
  "seat_move", "seat_replace", "set_guest_train", "set_eta", "edit_ch", "edit_spots"
]);

export function discordManager(state: RoomState, id: string): boolean {
  return Boolean(state.status === "active" && state.managerVersion && state.managerDiscordIds?.includes(id));
}

export function canOperate(state: RoomState, actor: UserRef, isMod: boolean): boolean {
  return canManageRoom(state, actor, isMod) || discordManager(state, actor.id);
}

const grantOptions = { domain: "room-manager-session-v1", maxLength: 512 };
const scope = (state: RoomState) => `${state.roomId}:${state.managerVersion}`;

// The code can be shown again to a leader without storing it in room data or interaction logs.
async function codeFor(state: RoomState, secret: string) {
  const signed = await signHmacJsonToken(scope(state), secret, { domain: "room-manager-code-v1" });
  return signed.split(".")[1]!.slice(0, 16);
}

export async function validManager(state: RoomState, grant: string | null, secret: string) {
  return Boolean(secret && state.status === "active" && state.managerVersion && grant &&
    await verifyHmacJsonToken(grant, secret, grantOptions) === scope(state));
}

export type AccessOperation = "manager_share" | "manager_rotate" | "manager_revoke" | "manager_redeem";

export function isAccessOperation(action: unknown): action is AccessOperation {
  return action === "manager_share" || action === "manager_rotate" ||
    action === "manager_revoke" || action === "manager_redeem";
}

// This endpoint is internal to the room object. Only a signed Discord interaction can supply discordId.
export async function managerAccess(stub: DurableObjectStub, state: RoomState, secret: string,
  operation: AccessOperation, actor: UserRef, isMod: boolean, input?: unknown, discordId?: string
): Promise<RoomCommandResponse & { managerCode?: string; managerToken?: string }> {
  if (!secret || state.status !== "active") return { ok: false, reply: "Manager access unavailable." };
  if (operation === "manager_redeem") {
    if (!state.managerVersion || typeof input !== "string" || input.trim() !== await codeFor(state, secret)) {
      return { ok: false, reply: "Invalid or expired Manager Code." };
    }
    if (!discordId) {
      return { ok: true, reply: "Manager access granted.", state,
        managerToken: await signHmacJsonToken(scope(state), secret, grantOptions) };
    }
  }
  const cmd: RoomCommand = {
    type: "manager_access", operation, roomId: state.roomId, interactionId: crypto.randomUUID(),
    actor, isMod, expectedVersion: state.managerVersion, discordId
  };
  const response = await stub.fetch("https://room.internal/command", { method: "POST", body: JSON.stringify(cmd) });
  const result = await response.json() as RoomCommandResponse;
  if (result.ok && result.state?.managerVersion && (operation === "manager_share" || operation === "manager_rotate")) {
    return { ...result, managerCode: await codeFor(result.state, secret) };
  }
  return result;
}
