import { MAX_SPOT_NOTE } from "./types.ts";
import { VERIFY_CODE_RE } from "./classicrank.ts";

const MAX_TIMESTAMP_SKEW_SEC = 300;
const HEX_RE = /^[0-9a-f]+$/i;
const AVATAR_HASH_RE = /^(a_)?[0-9a-f]{16,64}$/i;

const PERM_ADMINISTRATOR = 1n << 3n;
const PERM_MANAGE_CHANNELS = 1n << 4n;
const PERM_MANAGE_MESSAGES = 1n << 13n;
const PERM_VIEW_CHANNEL = 1n << 10n;
const PERM_SEND_MESSAGES = 1n << 11n;
const PERM_ATTACH_FILES = 1n << 15n;
const PERM_CREATE_PUBLIC_THREADS = 1n << 35n;
const PERM_SEND_MESSAGES_IN_THREADS = 1n << 38n;

// Discord thread channel types: ANNOUNCEMENT_THREAD(10), PUBLIC_THREAD(11), PRIVATE_THREAD(12)
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX_RE.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function verifyDiscordSignature(
  rawBody: Uint8Array,
  signatureHex: string | null,
  timestamp: string | null,
  publicKeyHex: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!signatureHex || !timestamp || !publicKeyHex) return false;
  if (signatureHex.length !== 128 || publicKeyHex.length !== 64) return false;
  if (!/^\d{9,12}$/.test(timestamp)) return false;

  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > MAX_TIMESTAMP_SKEW_SEC) {
    return false;
  }

  const sigBytes = hexToBytes(signatureHex);
  const keyBytes = hexToBytes(publicKeyHex);
  if (!sigBytes || !keyBytes) return false;

  const tsBytes = new TextEncoder().encode(timestamp);
  const payload = new Uint8Array(tsBytes.length + rawBody.length);
  payload.set(tsBytes, 0);
  payload.set(rawBody, tsBytes.length);

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify("Ed25519", cryptoKey, sigBytes, payload);
  } catch {
    return false;
  }
}

export function parsePermissions(permissions?: string): bigint {
  if (!permissions || !/^\d+$/.test(permissions)) return 0n;
  try {
    return BigInt(permissions);
  } catch {
    return 0n;
  }
}

export function hasModPermission(permissions?: string): boolean {
  const bits = parsePermissions(permissions);
  return (
    (bits & PERM_ADMINISTRATOR) !== 0n ||
    (bits & PERM_MANAGE_CHANNELS) !== 0n ||
    (bits & PERM_MANAGE_MESSAGES) !== 0n
  );
}

export function isThreadChannel(channelType?: number): boolean {
  return channelType !== undefined && THREAD_CHANNEL_TYPES.has(channelType);
}

export function hasBotPostPermission(appPermissions?: string, channelType?: number): boolean {
  if (!appPermissions) return true;
  const bits = parsePermissions(appPermissions);
  if ((bits & PERM_ADMINISTRATOR) !== 0n) return true;
  const sendBit = isThreadChannel(channelType)
    ? PERM_SEND_MESSAGES_IN_THREADS
    : PERM_SEND_MESSAGES;
  return (bits & PERM_VIEW_CHANNEL) !== 0n && (bits & sendBit) !== 0n;
}

export function hasBotAttachPermission(appPermissions?: string): boolean {
  if (!appPermissions) return true;
  const bits = parsePermissions(appPermissions);
  if ((bits & PERM_ADMINISTRATOR) !== 0n) return true;
  return (bits & PERM_ATTACH_FILES) !== 0n;
}

export function hasBotCreateThreadPermission(appPermissions?: string): boolean {
  if (!appPermissions) return true;
  const bits = parsePermissions(appPermissions);
  if ((bits & PERM_ADMINISTRATOR) !== 0n) return true;
  return (
    (bits & PERM_VIEW_CHANNEL) !== 0n &&
    (bits & PERM_CREATE_PUBLIC_THREADS) !== 0n &&
    (bits & PERM_SEND_MESSAGES_IN_THREADS) !== 0n
  );
}

export function truncateCodePoints(input: string, maxLen: number): string {
  return Array.from(input).slice(0, maxLen).join("");
}

export function sanitizeLabel(input: string, maxLen: number): string {
  let cleaned = input
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/<[@#&!]*\d+>/g, "")
    .replace(/@+(everyone|here)/gi, "$1")
    .replace(/[@`*_~|<>\[\]()\\]/g, "");

  // Strip URLs after removing obfuscating markdown characters (e.g. h*ttps://...)
  let prev = "";
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned.replace(/https?:\/\/\S*/gi, "");
  }

  cleaned = cleaned
    .replace(/^[\s#>-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return truncateCodePoints(cleaned, maxLen).trim();
}

/** Single-line spot note: whitespace collapsed, control/bidi chars stripped, blank -> null. */
export function sanitizeNote(input: unknown, maxLen: number = MAX_SPOT_NOTE): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return truncateCodePoints(cleaned, maxLen).trim() || null;
}

export function validateAvatarHash(hash?: string | null): string | null {
  if (!hash) return null;
  return AVATAR_HASH_RE.test(hash) ? hash : null;
}

export function isGuestUserId(userId?: string | null): boolean {
  return typeof userId === "string" && userId.startsWith("guest_");
}

export interface ParsedCustomId {
  roomId: string;
  action: string;
  arg?: string;
}

export function buildCustomId(
  roomId: string,
  action: string,
  arg?: string | number
): string {
  const parts = ["mq", roomId, action];
  if (arg !== undefined) parts.push(String(arg));
  const id = parts.join(":");
  if (id.length > 100) {
    throw new Error(`custom_id exceeds 100 chars: ${id.length}`);
  }
  return id;
}

const ACTIONS_WITH_INDEX = new Set(["fill", "fill_next", "take", "claim", "cover", "ping_cover"]);
const ACTIONS_WITH_SLUG = new Set([
  "open_modal",
  "offer_to",
  "seat_to",
  "ign",
  "ign_modal",
  "mp_seat",
  "mp_hand",
  "mp_start", "mp_delay",
  "mp_queue",
  "mp_off",
  "mp_unoffer",
  "leave",
  "mp_lead",
  "mp_remove",
  "mp_eta"
]);
const ACTIONS_NO_ARG = new Set([
  "seat_menu", "cover_menu", "cover_pick", "seat_pick", "join_pick", "edit_queue",
  "join",
  "leave",
  "qpref",
  "qtrain",
  "qstart",
  "open_web",
  "leader_tools",
  "manager_enter", "manager_share", "manager_rotate", "manager_revoke", "manager_redeem",
  "lt_back",
  "lt_players",
  "lt_eta",
  "lt_manage",
  "manage",
  "manage_back",
  "manage_players",
  "mp_pick",
  "mp_more",
  "mp_back",
  "step_down_leader",
  "move_menu",
  "move_back",
  "remove_menu",
  "assign_user",
  "bump",
  "claim_leader",
  "cancel_leader_claim",
  "pass_ign_modal",
  "editch",
  "editch_modal",
  "editspots",
  "editspots_text",
  "editspots_modal",
  "addign",
  "addign_modal",
  "rmseat",
  "rmq",
  "leadsel",
  "close",
  "reopen",
  "pick",
  "custom",
  "attach",
  "attach_modal",
  "ign",
  "ign_modal",
  "verify",
  "help",
  "eta_menu",
  "eta_pick"
]);

export function parseCustomId(raw?: string): ParsedCustomId | null {
  if (!raw || raw.length > 100) return null;
  const parts = raw.split(":");
  if (parts.length < 3 || parts.length > 4 || parts[0] !== "mq") return null;
  const roomId = parts[1];
  const action = parts[2];
  const arg = parts[3];
  if (!roomId || !action || !/^[a-z0-9_-]{1,24}$/i.test(roomId)) return null;

  // Verification buttons: mq:verify:check|swap:<ClassicRank code>, mq:verify:claim:<w|z>_<IGN>
  if (roomId === "verify") {
    if (action === "claim") {
      return parts.length === 4 && arg && /^[wz]_[A-Za-z0-9]{2,13}$/.test(arg)
        ? { roomId, action, arg }
        : null;
    }
    if ((action !== "check" && action !== "swap") || !arg || !VERIFY_CODE_RE.test(arg)) return null;
    return { roomId, action, arg };
  }

  if (action === "fill_named" || action === "next_named") {
    return parts.length === 4 && arg && /^\d_[a-z0-9_-]{1,60}$/i.test(arg) ? { roomId, action, arg } : null;
  }
  if (ACTIONS_WITH_INDEX.has(action)) {
    if (parts.length !== 4 || !arg || !/^\d+$/.test(arg)) return null;
    return { roomId, action, arg };
  }
  // <spot index>_<minutes>_<opaque occupant id>, where 0 minutes clears
  if (action === "eta_set") {
    return parts.length === 4 && arg && /^\d_\d{1,3}_[a-z0-9_-]{1,24}$/i.test(arg) ? { roomId, action, arg } : null;
  }
  if (ACTIONS_WITH_SLUG.has(action) && parts.length === 4) {
    if (!arg || !/^[a-z0-9_-]{1,24}$/i.test(arg)) return null;
    return { roomId, action, arg };
  }
  if (ACTIONS_NO_ARG.has(action) && parts.length === 3) {
    return { roomId, action };
  }
  return null;
}
