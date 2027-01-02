import type { SeatReplacement } from "./state/seat-ops.ts";
import { firstReadyWaiter, offerExpired } from "./state/shared.ts";
import { discordManager, managerActions, type AccessOperation } from "./managers.ts";
import { DurableObject } from "cloudflare:workers";
import type { Env, PresetSpot, RoomState, UserRef, World } from "./types.ts";
import {
  CLOSED_ROOM_PURGE_MS,
  ROOM_TTL_MS,
  EXPIRY_PING_MAX_AGE_MS,
  OPENING_TIMEOUT_MS,
  PING_TTL_MS,
  SYNC_RECOVERY_ALARM_MS
} from "./types.ts";
import { isAllowedClassicRankPhotoUrl, lookupClassicRankCharactersBatch, MAX_BATCH_NAMES, resolveStaticPhotoUrl } from "./classicrank.ts";
import { normalizeLevel } from "./state/identity.ts";
import { isGuestUserId, sanitizeLabel } from "./discord-security.ts";
import { upsertDirectoryEntry } from "./web-api.ts";
import {
  addGuestPlayer,
  adoptGuestSeat,
  cancelLeaderClaim,
  claimLeader,
  claimSpot,
  closeRoom,
  reopenRoom,
  buildDiscordWebRoomCode,
  createRoom,
  editChannel,
  editSpots,
  ensureRoomAliases,
  expirePendingLeaderClaim,
  expirePendingOffers,
  expireRoom,
  generatePublicSalt,
  joinQueue,
  leaveRoom,
  type LeaveScope,
  offerSpot,
  moveToQueue,
  opaqueRoomUserId,
  resolveRealRoomUserId,
  passLeader,
  refreshUserInRoom,
  stepDownLeader,
  syncLeader,
  canManageRoom,
  removeUser,
  reorderQueue,
  requestCover,
  seatOrMoveUser,
  serializeRoomForWeb,
  isStaleDiscordCode,
  generateDiscordRoomCode,
  ROOM_CODE_ATTEMPTS,
  updateQueuePreference,
  setSpotEta,
  type LeaderActor,
  type StateOutcome
} from "./state.ts";
import { handleDirectoryStoreRequest } from "./do/directory-store.ts";
import { handleProfileStoreRequest } from "./do/profile-store.ts";
import {
  IMAGE_RETRY_COOLDOWN_MS,
  imageCooldownMs,
  isRecoverableImage4xx,
  logImageFallback,
  runDiscordSyncLoop,
  type DiscordSyncHost,
  type MessageAttachmentRow
} from "./do/discord-sync.ts";
import { buildBoardPayload, type DiscordMessagePayload } from "./format.ts";
import { MonsterCatalog, RoomEmojiCache } from "./do/monster-emojis.ts";
import {
  createDiscordClient,
  DiscordApiError,
  type DiscordClient,
  type DiscordMessageResult,
  type FileUpload
} from "./discord-api.ts";
import { fetchRoomAvatars } from "./avatars.ts";
import { renderTacticalCardPng } from "./renderer.ts";

export type RoomCommand = { managerGrantVersion?: string } & (
  | {
      type: "manager_access";
      operation: AccessOperation;
      interactionId: string;
      roomId: string;
      actor: UserRef;
      isMod: boolean;
      expectedVersion?: string;
      discordId?: string;
    }
  | {
      type: "open";
      interactionId: string;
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
      canAttachFiles?: boolean;
    }
  | {
      type: "open_web";
      interactionId: string;
      roomId: string;
      webCode: string;
      mapSlug: string;
      mapName: string;
      shortName: string;
      ch: number;
      world: World;
      spots: PresetSpot[];
      creator: UserRef;
      isPublic?: boolean;
    }
  | {
      type: "attach_discord";
      interactionId: string;
      guildId: string;
      channelId: string;
      canAttachFiles?: boolean;
    }
  | {
      type: "adopt_guest";
      interactionId: string;
      roomId: string;
      actor: UserRef;
    }
  | {
      type: "join";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      actor: UserRef;
      preferredSpots?: number[];
      trainMinutes?: number | null;
      availableAt?: number | null;
    }
  | {
      type: "set_pref";
      interactionId: string;
      roomId: string;
      actorId: string;
      preferredSpots?: number[];
      trainMinutes?: number | null;
      availableAt?: number | null;
    }
  | {
      type: "set_guest_train";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      trainMinutes?: number | null;
      availableAt?: number | null;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "reorder_queue";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      anchorUserId: string;
      position: "before" | "after";
      actorId: string;
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "leave";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      actorId: string;
      /** Live-checked identity, to leave an entry made on another device. */
      actor?: LeaderActor;
      scope?: LeaveScope;
    }
  | {
      type: "seat_self";
      interactionId: string;
      roomId: string;
      spotIndex: number;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "fill";
      expectedNext?: string;
      allowEarly?: boolean;
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      spotIndex: number;
      targetUserId?: string;
      allowOccupied?: boolean;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "claim";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      spotIndex: number;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "request_cover";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      spotIndex: number;
      actor: UserRef;
    }
  | {
      type: "seat_move";
      replacement?: SeatReplacement;
      allowEarly?: boolean;
      interactionId: string;
      roomId: string;
      spotIndex: number;
      targetUserId: string;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "add_guest";
      replaceOccupantId?: string;
      interactionId: string;
      roomId: string;
      guest: UserRef;
      trainMinutes?: number;
      availableAt?: number;
      spotIndex: number | null;
      preferredSpots?: number[];
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "bump";
      interactionId: string;
      roomId: string;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "move_to_queue";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      preferredSpots?: number[];
      keepSeat?: boolean;
      queueOnly?: boolean;
      mergePrefs?: boolean;
      actorId: string;
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "step_down_leader";
      interactionId: string;
      roomId: string;
      actorId: string;
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "claim_leader";
      interactionId: string;
      roomId: string;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "cancel_leader_claim";
      interactionId: string;
      roomId: string;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: LeaderActor;
      isMod?: boolean;
    }
  | {
      type: "remove";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      scope?: LeaveScope;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "pass_leader";
      interactionId: string;
      roomId: string;
      /** A room or recent player; omit when `targetUser` is given. */
      targetUserId?: string;
      /** Pre-resolved by the Worker for typed IGNs and guests. */
      targetUser?: UserRef;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "edit_ch";
      interactionId: string;
      roomId: string;
      newCh: number;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "edit_spots";
      interactionId: string;
      roomId: string;
      spots: PresetSpot[];
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "close";
      interactionId: string;
      roomId?: string;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "reopen";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: UserRef;
      isMod: boolean;
    }
  | {
      type: "set_eta";
      interactionId: string;
      roomId: string;
      /** Required unless targetUserId is given. */
      spotIndex?: number;
      /** Manage Players (Leader/Mod only): wherever this player is seated right now. */
      targetUserId?: string;
      /** Rejects the write if someone else now holds the spot. */
      expectedOccupantId?: string;
      /** 1–720, or null / 0 to clear. */
      minutes: number | null;
      actorId: string;
      /** Live-checked identity, for cross-device Leader matching. */
      actor?: LeaderActor;
      isMod?: boolean;
    }
  | {
      type: "refresh_user";
      interactionId: string;
      /** When set, only that room is refreshed, never a replacement in the same channel. */
      roomId?: string;
      actor: UserRef;
    });

export interface RoomCommandResponse {
  ok: boolean;
  reply: string;
  state?: RoomState;
  /** Set by `adopt_guest`: false when there was no guest seat to link. */
  adopted?: boolean;
  /** Set by `open_web` when the code's room is still active, so the caller can pick another. */
  codeTaken?: boolean;
}

type LegacyPendingEditRow = {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  payload_json: string;
  next_retry_at: number;
  attempts: number;
};

const SEEN_RETENTION_MS = 60 * 60 * 1000;
const MAX_MESSAGE_ATTACHMENT_ROWS = 32;

function normalizeRoomState(raw: RoomState): RoomState {
  const renderedRev =
    typeof raw.lastRenderedVisualRevision === "number" &&
    Number.isFinite(raw.lastRenderedVisualRevision)
      ? raw.lastRenderedVisualRevision
      : 0;
  const normalized: RoomState = {
    ...raw,
    publicSalt: raw.publicSalt || generatePublicSalt(),
    publicAliases:
      raw.publicAliases && typeof raw.publicAliases === "object"
        ? { ...raw.publicAliases }
        : {},
    lastAttachmentId: raw.lastAttachmentId ?? null,
    lastAttachmentFilename: raw.lastAttachmentFilename ?? null,
    lastRenderedVisualRevision: renderedRev
  };
  if (normalized.leaderId && normalized.leader?.id !== normalized.leaderId) {
    syncLeader(normalized);
  }
  ensureRoomAliases(normalized);
  return normalized;
}

// Only linked boards with live timers need minute edits. An earlier
// availability change must also refresh the next-player button on time.
function etaRefreshDeadline(state: RoomState): number | null {
  if (state.status !== "active" || !state.messageId) return null;
  const last = state.etaRefresh?.revision === state.revision ? state.etaRefresh.lastAt : state.updatedAt;
  if (last === null) return null;
  const ticking = state.queue.length > 0 || state.spots.some(s => s.occupant && (s.seatedAt != null || s.leavingAt != null));
  let next = ticking ? last + 60_000 : Infinity;
  for (const entry of state.queue) {
    if (entry.availableAt && entry.availableAt > last) next = Math.min(next, entry.availableAt);
  }
  return Number.isFinite(next) ? next : null;
}

const LEVEL_REFRESH_MS = 60 * 60 * 1000;

function listedCharacters(state: RoomState): (UserRef & { ign: string })[] {
  return [
    state.leader,
    ...state.spots.flatMap(spot => [spot.occupant, spot.pendingOffer?.user]),
    ...state.queue.map(entry => entry.user),
    state.pendingLeaderClaim?.requester
  ].filter((user): user is UserRef & { ign: string } => Boolean(user?.ign) &&
    (!user?.world || user.world === state.world) &&
    (!user?.verifiedWorld || user.verifiedWorld === state.world));
}

// Joining, claiming a spot or adopting a guest can supply an old browser profile
// or signed session. Reuse only the room's own ClassicRank results, never proof.
function applyRankProfiles(state: RoomState) {
  let changed = false;
  let photoChanged = false;
  if (!state.rankProfiles?.length) return { changed, photoChanged };
  const profiles = new Map(state.rankProfiles.map(p => [p.ign.toLowerCase(), p]));
  for (const user of listedCharacters(state)) {
    const profile = profiles.get(user.ign.toLowerCase());
    if (!profile) continue;
    if (profile.level != null && profile.level !== user.level) {
      user.level = profile.level;
      changed = true;
    }
    if (profile.photoUrl && profile.photoUrl !== user.maplePhotoUrl) {
      user.maplePhotoUrl = profile.photoUrl;
      photoChanged = true;
      changed = true;
    }
  }
  return { changed, photoChanged };
}

export class MapRoomDO extends DurableObject<Env> {
  private syncInFlight = false;
  private syncDirty = false;
  private stickyBumpRequested = false;
  /** One-shot: lets a single Bump render through the image cooldown. */
  private bumpImageRetryRequested = false;
  /** In memory only: an evicted DO starts at 0 and simply checks again. */
  private lastBoardActivityAt = 0;
  private syncPromise: Promise<void> | null = null;
  private openingInteractionId: string | null = null;
  private openingPromise: Promise<RoomCommandResponse> | null = null;
  private readonly discord: DiscordClient;
  private readonly roomEmojis = new RoomEmojiCache();
  private monsterCatalog?: MonsterCatalog;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS seen_interactions (
          id TEXT PRIMARY KEY,
          reply TEXT NOT NULL,
          ok INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_edits (
          message_id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          state_json TEXT,
          legacy_payload_json TEXT,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_attachments (
          message_id TEXT PRIMARY KEY,
          attachment_id TEXT,
          attachment_filename TEXT,
          rendered_visual_revision INTEGER NOT NULL,
          image_retry_after INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_pings (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          spot_index INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          seated_at INTEGER NOT NULL,
          spot_label TEXT NOT NULL,
          map_name TEXT NOT NULL,
          ch INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_expiry_pings (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          spot_index INTEGER NOT NULL,
          offered_name TEXT NOT NULL,
          offered_user_id TEXT,
          expires_at INTEGER NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_leader_pings (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          requested_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_cover_pings (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          spot_index INTEGER NOT NULL,
          requester_name TEXT NOT NULL,
          is_open INTEGER NOT NULL,
          leaving_at INTEGER,
          expires_at INTEGER NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_deletes (
          message_id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS directory_claim (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          blocked_until INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS user_profiles (
          user_id TEXT PRIMARY KEY,
          ign TEXT NOT NULL,
          world TEXT NOT NULL,
          job TEXT,
          level INTEGER,
          photo_url TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS channel_meta (
          channel_id TEXT PRIMARY KEY,
          launcher_message_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS map_templates (
          map_slug TEXT PRIMARY KEY,
          spots_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS web_rooms (
          code TEXT PRIMARY KEY,
          do_name TEXT NOT NULL,
          room_id TEXT NOT NULL,
          source TEXT NOT NULL,
          map_slug TEXT NOT NULL,
          map_name TEXT NOT NULL,
          short_name TEXT NOT NULL,
          ch INTEGER NOT NULL,
          world TEXT NOT NULL,
          active_count INTEGER NOT NULL,
          spot_count INTEGER NOT NULL,
          queue_count INTEGER NOT NULL,
          is_public INTEGER NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verified_igns (
          ign_lower TEXT NOT NULL,
          world TEXT NOT NULL,
          ign TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          verified_at INTEGER NOT NULL,
          PRIMARY KEY (ign_lower, world)
        );
        CREATE TABLE IF NOT EXISTS verified_ign_owners (
          ign_lower TEXT NOT NULL,
          world TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          ign TEXT NOT NULL,
          verified_at INTEGER NOT NULL,
          PRIMARY KEY (ign_lower, world, owner_id)
        );
        CREATE TABLE IF NOT EXISTS verify_challenges (
          owner_id TEXT NOT NULL,
          ign_lower TEXT NOT NULL,
          world TEXT NOT NULL,
          ign TEXT NOT NULL,
          code TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (owner_id, ign_lower, world)
        );
      `);

      // Move single-owner passes into the multi-owner table. Emptying the old table
      // makes this run once, so a released owner can never come back.
      ctx.storage.transactionSync(() => {
        ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO verified_ign_owners (ign_lower, world, owner_id, ign, verified_at)
           SELECT ign_lower, world, owner_id, ign, verified_at FROM verified_igns`
        );
        ctx.storage.sql.exec("DELETE FROM verified_igns");
      });

      // Migrate PR 1 pending_edits schema (payload_json -> state_json + legacy_payload_json)
      // while preserving ALL historical pending rows (including older rooms' close retries)
      // and without re-enqueuing dormant closed rooms.
      const cols = ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(pending_edits)")
        .toArray();
      if (cols.length > 0 && !cols.some((c) => c.name === "state_json")) {
        ctx.storage.transactionSync(() => {
          const legacyRows = ctx.storage.sql
            .exec<LegacyPendingEditRow>(
              "SELECT message_id, channel_id, room_id, revision, payload_json, next_retry_at, attempts FROM pending_edits"
            )
            .toArray();
          ctx.storage.sql.exec("DROP TABLE pending_edits");
          ctx.storage.sql.exec(`
            CREATE TABLE pending_edits (
              message_id TEXT PRIMARY KEY,
              channel_id TEXT NOT NULL,
              room_id TEXT NOT NULL,
              revision INTEGER NOT NULL,
              state_json TEXT,
              legacy_payload_json TEXT,
              next_retry_at INTEGER NOT NULL,
              attempts INTEGER NOT NULL
            )
          `);
          for (const row of legacyRows) {
            ctx.storage.sql.exec(
              `INSERT INTO pending_edits (message_id, channel_id, room_id, revision, state_json, legacy_payload_json, next_retry_at, attempts)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
              row.message_id,
              row.channel_id,
              row.room_id,
              row.revision,
              row.payload_json,
              row.next_retry_at,
              row.attempts
            );
          }
          const existing = this.loadState();
          if (existing && existing.status === "active" && existing.messageId) {
            this.enqueueBoardEdit(existing, Date.now());
          }
        });
      } else if (cols.length > 0 && !cols.some((c) => c.name === "legacy_payload_json")) {
        ctx.storage.sql.exec("ALTER TABLE pending_edits ADD COLUMN legacy_payload_json TEXT");
      }

      const attCols = ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(message_attachments)")
        .toArray();
      if (attCols.length > 0 && !attCols.some((c) => c.name === "image_retry_after")) {
        ctx.storage.sql.exec(
          "ALTER TABLE message_attachments ADD COLUMN image_retry_after INTEGER NOT NULL DEFAULT 0"
        );
      }

      const expiryCols = ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(pending_expiry_pings)")
        .toArray();
      if (expiryCols.length > 0 && !expiryCols.some((c) => c.name === "offered_user_id")) {
        ctx.storage.sql.exec("ALTER TABLE pending_expiry_pings ADD COLUMN offered_user_id TEXT");
      }

      const profCols = ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(user_profiles)")
        .toArray();
      if (profCols.length > 0 && !profCols.some((c) => c.name === "verified")) {
        ctx.storage.sql.exec(
          "ALTER TABLE user_profiles ADD COLUMN verified INTEGER NOT NULL DEFAULT 0"
        );
      }
      if (profCols.length > 0 && !profCols.some((c) => c.name === "verified_at")) {
        ctx.storage.sql.exec("ALTER TABLE user_profiles ADD COLUMN verified_at INTEGER");
      }

      const existingState = this.loadState();
      if (this.hasPendingWork() || existingState?.status === "closed" ||
          existingState?.status === "active") {
        await this.rescheduleAlarm(Date.now() + 1000);
      }
    });
  }

  private loadState(): RoomState | null {
    const rows = this.ctx.storage.sql
      .exec<{ state_json: string }>("SELECT state_json FROM room WHERE id = 1")
      .toArray();
    const row = rows[0];
    if (!row) return null;
    const raw = JSON.parse(row.state_json) as RoomState;
    // Migrate the old one-day timer from the last activity, never from a read.
    // Older Discord attachments advanced updatedAt without advancing expiresAt.
    const oldExpiry = raw.expiresAt;
    if (raw.status === "active" && oldExpiry <= raw.updatedAt + 86_400_000) {
      raw.expiresAt = raw.updatedAt + ROOM_TTL_MS;
    } else if (raw.status === "closed") {
      raw.expiresAt = raw.updatedAt + CLOSED_ROOM_PURGE_MS;
    }
    const hadSalt = Boolean(raw.publicSalt);
    const prevAliasCount =
      raw.publicAliases && typeof raw.publicAliases === "object"
        ? Object.keys(raw.publicAliases).length
        : 0;
    const normalized = normalizeRoomState(raw);
    const nextAliasCount = Object.keys(normalized.publicAliases ?? {}).length;
    if (raw.expiresAt !== oldExpiry || !hadSalt || !raw.publicAliases || nextAliasCount !== prevAliasCount) {
      this.ctx.storage.sql.exec(
        `INSERT INTO room (id, state_json) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
        JSON.stringify(normalized)
      );
    }
    return normalized;
  }

  private saveState(state: RoomState, broadcast = true): void {
    if (state.status === "active") applyRankProfiles(state);
    if (!state.publicSalt) state.publicSalt = generatePublicSalt();
    ensureRoomAliases(state);
    const normalized = normalizeRoomState(state);
    state.publicAliases = normalized.publicAliases;
    this.ctx.storage.sql.exec(
      `INSERT INTO room (id, state_json) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
      JSON.stringify(normalized)
    );
    if (broadcast) this.broadcastState(normalized);
  }

  private broadcastState(state: RoomState): void {
    if (typeof this.ctx.getWebSockets !== "function") return;
    const sockets = this.ctx.getWebSockets();
    if (!sockets || sockets.length === 0) return;
    const payload = JSON.stringify({
      type: "state",
      state: serializeRoomForWeb(state)
    });
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        // Ignore disconnected sockets
      }
    }
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {
        // Ignore
      }
    }
  }

  override webSocketClose(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      // Ignore
    }
  }

  private getMessageAttachment(messageId: string): MessageAttachmentRow | null {
    const rows = this.ctx.storage.sql
      .exec<MessageAttachmentRow>(
        "SELECT message_id, attachment_id, attachment_filename, rendered_visual_revision, image_retry_after FROM message_attachments WHERE message_id = ?",
        messageId
      )
      .toArray();
    return rows[0] ?? null;
  }

  private saveMessageAttachment(
    messageId: string,
    attachmentId: string | null,
    attachmentFilename: string | null,
    renderedVisualRevision: number,
    now: number,
    imageRetryAfter = 0
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO message_attachments (message_id, attachment_id, attachment_filename, rendered_visual_revision, image_retry_after, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         attachment_id = excluded.attachment_id,
         attachment_filename = excluded.attachment_filename,
         rendered_visual_revision = excluded.rendered_visual_revision,
         image_retry_after = excluded.image_retry_after,
         updated_at = excluded.updated_at`,
      messageId,
      attachmentId,
      attachmentFilename,
      renderedVisualRevision,
      imageRetryAfter,
      now
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM message_attachments WHERE message_id NOT IN (
         SELECT message_id FROM message_attachments ORDER BY updated_at DESC LIMIT ?
       )`,
      MAX_MESSAGE_ATTACHMENT_ROWS
    );
  }

  private getBlockedUntil(): number {
    const rows = this.ctx.storage.sql
      .exec<{ blocked_until: number }>("SELECT blocked_until FROM sync_meta WHERE id = 1")
      .toArray();
    return rows[0]?.blocked_until ?? 0;
  }

  private setBlockedUntil(until: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sync_meta (id, blocked_until) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET blocked_until = MAX(sync_meta.blocked_until, excluded.blocked_until)`,
      until
    );
  }

  private lookupSeen(interactionId: string): RoomCommandResponse | null {
    const rows = this.ctx.storage.sql
      .exec<{ reply: string; ok: number }>(
        "SELECT reply, ok FROM seen_interactions WHERE id = ?",
        interactionId
      )
      .toArray();
    const row = rows[0];
    return row ? { ok: row.ok === 1, reply: row.reply } : null;
  }

  private recordSeen(interactionId: string, res: RoomCommandResponse, now: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO seen_interactions (id, reply, ok, created_at) VALUES (?, ?, ?, ?)",
      interactionId,
      res.reply,
      res.ok ? 1 : 0,
      now
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM seen_interactions WHERE created_at < ?",
      now - SEEN_RETENTION_MS
    );
  }

  private enqueueBoardEdit(state: RoomState, now: number, clockOnly = false): void {
    if (!state.messageId) return;
    const normalized = normalizeRoomState(state);
    const earliest = Math.max(now, this.getBlockedUntil());
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_edits (message_id, channel_id, room_id, revision, state_json, legacy_payload_json, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, NULL, ?, 0)
       ON CONFLICT(message_id) DO UPDATE SET
         channel_id = excluded.channel_id,
         room_id = excluded.room_id,
         revision = excluded.revision,
         state_json = excluded.state_json,
         legacy_payload_json = NULL,
         next_retry_at = MAX(pending_edits.next_retry_at, excluded.next_retry_at),
         attempts = CASE
           WHEN pending_edits.next_retry_at > excluded.next_retry_at THEN pending_edits.attempts
           ELSE 0
         END`,
      normalized.messageId,
      normalized.channelId,
      normalized.roomId,
      normalized.revision,
      JSON.stringify(clockOnly ? { ...normalized, clockOnly } : normalized),
      earliest
    );
  }

  private getPendingEditRevision(messageId: string): number | null {
    const rows = this.ctx.storage.sql
      .exec<{ revision: number }>("SELECT revision FROM pending_edits WHERE message_id = ?", messageId)
      .toArray();
    return rows[0]?.revision ?? null;
  }

  private enqueuePromotionPing(
    id: string,
    state: RoomState,
    promoted: NonNullable<Extract<StateOutcome, { ok: true }>["promoted"]>,
    now: number
  ): void {
    if (!state.messageId || !state.channelId || state.channelId === "web") return;
    const earliest = Math.max(now, this.getBlockedUntil());
    const spot = state.spots[promoted.spotIndex];
    const markerTs = spot?.pendingOffer?.offeredAt ?? spot?.seatedAt ?? now;
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_pings
       (id, channel_id, room_id, spot_index, user_id, seated_at, spot_label, map_name, ch, expires_at, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      id,
      state.channelId,
      state.roomId,
      promoted.spotIndex,
      promoted.user.id,
      markerTs,
      promoted.spotLabel,
      state.mapName,
      state.ch,
      promoted.offerExpiresAt ?? now + PING_TTL_MS,
      earliest
    );
  }

  /** Queues a Discord channel ping to alert the current Leader of a Leadership request. */
  private enqueueLeaderClaimPing(state: RoomState, now: number): void {
    const claim = state.pendingLeaderClaim;
    const { channelId, messageId, roomId } = state;
    if (!claim || !messageId || !channelId || channelId === "web") return;
    // Doubles as the Discord nonce, capped at 25 characters
    const id = `l${claim.requestedAt.toString(36)}-${roomId.slice(-8)}`;
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_leader_pings
       (id, channel_id, room_id, requested_at, expires_at, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      id,
      channelId,
      roomId,
      claim.requestedAt,
      claim.expiresAt,
      Math.max(now, this.getBlockedUntil())
    );
  }

  /** Queues a Leader notice for each offer on `before` that just expired, since nothing re-offers it. */
  private enqueueExpiryPings(before: RoomState, after: RoomState, now: number): void {
    const { channelId, messageId, roomId } = after;
    if (!messageId || !channelId || channelId === "web") return;
    for (const spot of before.spots) {
      const offer = spot.pendingOffer;
      if (!offer || !offerExpired(offer, now)) continue;
      // Doubles as the Discord nonce, which is capped at 25 characters
      const id = `x${offer.offeredAt.toString(36)}-${spot.index}-${roomId.slice(-8)}`;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO pending_expiry_pings
         (id, channel_id, room_id, spot_index, offered_name, offered_user_id, expires_at, next_retry_at, attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        id,
        channelId,
        roomId,
        spot.index,
        sanitizeLabel(offer.user.ign || offer.user.name, 32) || "Player",
        offer.user.id,
        now + EXPIRY_PING_MAX_AGE_MS,
        Math.max(now, this.getBlockedUntil())
      );
    }
  }

  /** Queues a `@here` cover request ping inside the linked Discord thread. */
  private enqueueCoverPing(
    state: RoomState,
    req: NonNullable<Extract<StateOutcome, { ok: true }>["coverRequest"]>,
    now: number
  ): void {
    const { channelId, messageId, roomId } = state;
    if (!messageId || !channelId || channelId === "web") return;
    // Doubles as the Discord nonce, capped at 25 characters
    const id = `c${req.requestedAt.toString(36)}-${req.spotIndex}-${roomId.slice(-8)}`;
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_cover_pings
       (id, channel_id, room_id, spot_index, requester_name, is_open, leaving_at, expires_at, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      id,
      channelId,
      roomId,
      req.spotIndex,
      req.requesterName,
      req.isOpen ? 1 : 0,
      req.leavingAt,
      now + EXPIRY_PING_MAX_AGE_MS,
      Math.max(now, this.getBlockedUntil())
    );
  }

  private async resolveDiscordMentionId(
    guildId: string | undefined,
    world: string,
    user: UserRef | null | undefined
  ): Promise<string | null> {
    if (!user) return null;
    if (/^\d{15,22}$/.test(user.id)) return user.id;
    const ign = (user.ign || user.name || "").trim();
    if (!guildId || !ign || !this.env.MAP_ROOMS) return null;
    try {
      const stub = this.env.MAP_ROOMS.get(this.env.MAP_ROOMS.idFromName(`${guildId}:profiles`));
      const res = await stub.fetch(
        `https://room.internal/profile-by-ign?ign=${encodeURIComponent(ign)}&world=${encodeURIComponent(world)}`
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { userId?: string | null };
      return data.userId && /^\d{15,22}$/.test(data.userId) ? data.userId : null;
    } catch {
      return null;
    }
  }

  private getEarliestPendingRetry(): number | null {
    const eRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_edits ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const pRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_pings ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const xRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_expiry_pings ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const lRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_leader_pings ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const cRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_cover_pings ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const dRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_deletes ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const candidates: number[] = [];
    if (xRows[0]) candidates.push(xRows[0].next_retry_at);
    if (lRows[0]) candidates.push(lRows[0].next_retry_at);
    if (cRows[0]) candidates.push(cRows[0].next_retry_at);
    if (dRows[0]) candidates.push(dRows[0].next_retry_at);
    if (eRows[0]) candidates.push(eRows[0].next_retry_at);
    if (pRows[0]) candidates.push(pRows[0].next_retry_at);
    if (candidates.length === 0) return null;
    return Math.max(Math.min(...candidates), this.getBlockedUntil());
  }

  private hasPendingWork(): boolean {
    return this.getEarliestPendingRetry() !== null;
  }

  private levelRefreshDeadline(state: RoomState): number | null {
    if (!this.env.CLASSICRANK_API_KEY || state.status !== "active" || !listedCharacters(state).length) {
      return null;
    }
    // Existing boards without a snapshot get a catch-up check on their next wake.
    if (!state.rankProfiles || !state.nextLevelRefreshAt) return state.createdAt + 3000;
    const known = new Set(state.rankProfiles.map(p => p.ign.toLowerCase()));
    const added = listedCharacters(state).some(user => !known.has(user.ign.toLowerCase()));
    return added ? Math.min(state.nextLevelRefreshAt, state.updatedAt + 3000) : state.nextLevelRefreshAt;
  }

  private async refreshLevels(): Promise<void> {
    const room = this.loadState();
    if (!room) return;
    const deadline = this.levelRefreshDeadline(room);
    if (deadline === null || deadline > Date.now() || room.expiresAt <= Date.now()) return;

    const hourly = !room.rankProfiles || !room.nextLevelRefreshAt || room.nextLevelRefreshAt <= Date.now();
    const profiles = new Map(room.rankProfiles?.map(p => [p.ign.toLowerCase(), p]));
    const users = new Map(listedCharacters(room).map(user => [user.ign.toLowerCase(), user]));
    const names = [...users].filter(([key]) => hourly || !profiles.has(key)).map(([, user]) => user.ign);
    // Remember misses too, so an unknown IGN cannot cause an immediate alarm loop.
    for (const ign of names) {
      if (!profiles.has(ign.toLowerCase())) profiles.set(ign.toLowerCase(), { ign, level: null, photoUrl: null });
    }
    for (let i = 0; i < names.length; i += MAX_BATCH_NAMES) {
      const result = await lookupClassicRankCharactersBatch(
        names.slice(i, i + MAX_BATCH_NAMES), room.world, this.env.CLASSICRANK_API_KEY, fetch, { fresh: hourly }
      );
      if (!result.ok) break;
      await Promise.all(result.characters.map(async character => {
        const key = character.ign.toLowerCase();
        const previous = profiles.get(key)!;
        let photoUrl = previous.photoUrl;
        if (character.photoUrl) {
          // Batch results usually point to avatar redirects. Reuse the same
          // version of a known static image without fetching the redirect again.
          const stored = photoUrl ?? users.get(key)?.maplePhotoUrl;
          const version = character.photoUrl.split("?v=")[1];
          const unchanged = !isAllowedClassicRankPhotoUrl(character.photoUrl) &&
            isAllowedClassicRankPhotoUrl(stored) && version && stored.endsWith("?v=" + version);
          photoUrl = unchanged ? stored : await resolveStaticPhotoUrl(character.photoUrl, fetch) ?? photoUrl;
        }
        profiles.set(key, { ign: character.ign, level: normalizeLevel(character.level) ?? previous.level, photoUrl });
      }));
    }
    // The room may have changed while ClassicRank was responding. New arrivals
    // absent from this batch still get a check, without shifting the hourly timer.
    const current = this.loadState();
    const now = Date.now();
    if (!current || current.status !== "active" || current.roomId !== room.roomId ||
        current.world !== room.world || current.expiresAt <= now) return;

    if (hourly) current.nextLevelRefreshAt = now + LEVEL_REFRESH_MS;
    const active = new Set(listedCharacters(current).map(user => user.ign.toLowerCase()));
    current.rankProfiles = [...profiles.values()].filter(p => active.has(p.ign.toLowerCase()));
    const { changed, photoChanged } = applyRankProfiles(current);
    this.ctx.storage.transactionSync(() => {
      if (changed) current.revision++;
      if (photoChanged) current.visualRevision++;
      this.saveState(current, changed);
      if (changed) this.enqueueBoardEdit(current, now);
    });
  }

  private async rescheduleAlarm(minPendingAt?: number): Promise<void> {
    const state = this.loadState();
    const deadlines: number[] = [];
    if (state && state.status === "active") {
      deadlines.push(state.expiresAt);
      const etaAt = etaRefreshDeadline(state);
      if (etaAt !== null) deadlines.push(Math.max(etaAt, this.getBlockedUntil()));
      const refreshAt = this.levelRefreshDeadline(state);
      if (refreshAt !== null) deadlines.push(refreshAt);
      // The room has outlived its directory row: wake in time to renew it
      const published = this.directoryClaimExpiry();
      if (state.source !== "web" && published !== null && state.expiresAt > published) {
        deadlines.push(published);
      }
      for (const spot of state.spots) {
        if (spot.pendingOffer?.expiresAt != null) {
          deadlines.push(spot.pendingOffer.expiresAt);
        }
      }
      if (state.pendingLeaderClaim) {
        deadlines.push(state.pendingLeaderClaim.expiresAt);
      }
    } else if (state && state.status === "closed") {
      deadlines.push(state.updatedAt + CLOSED_ROOM_PURGE_MS);
    }
    const nextRetry = this.getEarliestPendingRetry();
    if (nextRetry !== null) {
      deadlines.push(minPendingAt !== undefined ? Math.max(nextRetry, minPendingAt) : nextRetry);
    }
    if (deadlines.length === 0) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.min(...deadlines));
    }
  }

  private reconcileExpiry(now: number): RoomState | null {
    const state = this.loadState();
    if (!state) return null;

    if (
      state.status === "closed" &&
      now >= state.updatedAt + CLOSED_ROOM_PURGE_MS &&
      !this.hasPendingWork()
    ) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM room");
        this.ctx.storage.sql.exec("DELETE FROM seen_interactions");
        this.ctx.storage.sql.exec("DELETE FROM pending_edits");
        this.ctx.storage.sql.exec("DELETE FROM pending_pings");
        this.ctx.storage.sql.exec("DELETE FROM pending_expiry_pings");
        this.ctx.storage.sql.exec("DELETE FROM pending_cover_pings");
        this.ctx.storage.sql.exec("DELETE FROM pending_deletes");
        this.ctx.storage.sql.exec("DELETE FROM message_attachments");
      });
      return null;
    }

    if (state.status === "closed") {
      this.ctx.waitUntil(this.rescheduleAlarm().catch(() => {}));
      return state;
    }

    if (state.status === "opening" && now - state.updatedAt >= OPENING_TIMEOUT_MS) {
      const closed = expireRoom(state, now);
      this.saveState(closed);
      return closed;
    }

    if (state.status === "active" && now >= state.expiresAt) {
      const closed = expireRoom(state, now);
      this.ctx.storage.transactionSync(() => {
        this.saveState(closed);
        this.enqueueBoardEdit(closed, now);
      });
      this.ctx.waitUntil(
        this.armRecoveryAndSync(now).catch((err) => console.error("Expiry sync failed:", err))
      );
      return closed;
    }

    if (state.status === "active") {
      const afterOffers = expirePendingOffers(state, now) ?? state;
      const next = expirePendingLeaderClaim(afterOffers, now).state;
      if (next !== state) {
        this.ctx.storage.transactionSync(() => {
          this.saveState(next);
          this.enqueueBoardEdit(next, now);
          this.enqueueExpiryPings(state, next, now);
        });
        this.ctx.waitUntil(
          this.armRecoveryAndSync(now).catch((err) => console.error("Offer/claim expiry sync failed:", err))
        );
        return next;
      }
    }

    return state;
  }

  private validateRoomContext(
    state: RoomState | null,
    roomId?: string,
    sourceMessageId?: string
  ): string | null {
    if (!state || state.status !== "active") {
      return "There is no active map queue in this channel.";
    }
    if (roomId && state.roomId !== roomId) {
      return "That board is from an older map session.";
    }
    if (sourceMessageId && state.messageId && state.messageId !== sourceMessageId) {
      return "That button belongs to an outdated board message.";
    }
    return null;
  }

  private async tryRenderBoardImage(state: RoomState): Promise<FileUpload | undefined> {
    try {
      const avatars = await fetchRoomAvatars(state);
      const bytes = await renderTacticalCardPng(state, avatars);
      return {
        filename: `map-r${state.visualRevision}.png`,
        bytes,
        contentType: "image/png"
      };
    } catch (err) {
      console.error("Minimap render failed; falling back to text-only board:", err);
      return undefined;
    }
  }

  private async armRecoveryAndSync(now: number): Promise<void> {
    await this.rescheduleAlarm(now + SYNC_RECOVERY_ALARM_MS);
    await this.triggerSync();
  }

  private triggerSync(): Promise<void> {
    this.syncDirty = true;
    if (this.syncInFlight && this.syncPromise) {
      return this.syncPromise;
    }
    this.syncInFlight = true;
    this.syncPromise = this.runSyncLoop();
    return this.syncPromise;
  }

  private buildSyncHost(): DiscordSyncHost {
    return {
      storage: this.ctx.storage,
      discord: this.discord,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      loadState: () => this.loadState(),
      saveState: (state, broadcast) => this.saveState(state, broadcast),
      normalizeState: (raw) => normalizeRoomState(raw),
      getBlockedUntil: () => this.getBlockedUntil(),
      setBlockedUntil: (until) => this.setBlockedUntil(until),
      getMessageAttachment: (messageId) => this.getMessageAttachment(messageId),
      saveMessageAttachment: (messageId, attId, attFilename, rev, now, retryAfter) =>
        this.saveMessageAttachment(messageId, attId, attFilename, rev, now, retryAfter),
      getPendingEditRevision: (messageId) => this.getPendingEditRevision(messageId),
      enqueueBoardEdit: (state, now) => this.enqueueBoardEdit(state, now),
      resolveDiscordMentionId: (guildId, world, user) =>
        this.resolveDiscordMentionId(guildId, world, user),
      tryRenderBoardImage: (state) => this.tryRenderBoardImage(state),
      getMonsterIds: (slug) => this.roomEmojis.get(this.env, slug),
      postBoardWithAmbiguousRetry: (channelId, payload, file) =>
        this.postBoardWithAmbiguousRetry(channelId, payload, file),
      rescheduleAlarm: () => this.rescheduleAlarm(),
      isSyncDirty: () => this.syncDirty,
      setSyncDirty: (dirty) => {
        this.syncDirty = dirty;
      },
      isStickyBumpRequested: () => this.stickyBumpRequested,
      setStickyBumpRequested: (requested) => {
        this.stickyBumpRequested = requested;
      },
      isBumpImageRetryRequested: () => this.bumpImageRetryRequested,
      setBumpImageRetryRequested: (requested) => {
        this.bumpImageRetryRequested = requested;
      },
      getLastBoardActivityAt: () => this.lastBoardActivityAt,
      setLastBoardActivityAt: (at) => {
        this.lastBoardActivityAt = at;
      }
    };
  }

  private async runSyncLoop(): Promise<void> {
    const host = this.buildSyncHost();
    try {
      do {
        await runDiscordSyncLoop(host);
      } while (this.syncDirty && Date.now() >= this.getBlockedUntil());
    } finally {
      this.syncInFlight = false;
      this.syncPromise = null;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin === "https://room.internal" && url.pathname === "/monster-emojis" && request.method === "GET") {
      this.monsterCatalog ??= new MonsterCatalog();
      const ids = this.monsterCatalog.resolve(url.searchParams.get("map") ?? "", this.env.DISCORD_APPLICATION_ID, this.discord);
      this.ctx.waitUntil(ids);
      return Response.json(await ids);
    }
    if (url.pathname === "/ws" && request.method === "GET") {
      const current = this.reconcileExpiry(Date.now());
      // Checked here, with no await before the accept, so a replacement board cannot slip in between
      const discordCode = url.searchParams.get("discordCode");
      if (discordCode !== null && (current?.status !== "active" || isStaleDiscordCode(current, discordCode))) {
        return Response.json({ ok: false, error: "This map queue is no longer active." }, { status: 404 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      if (current) {
        try {
          server.send(
            JSON.stringify({
              type: "state",
              state: serializeRoomForWeb(current)
            })
          );
        } catch {
          // Ignore send error on freshly opened socket
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    const directoryRes = await handleDirectoryStoreRequest(this.ctx.storage, url, request);
    if (directoryRes) return directoryRes;
    if (url.pathname === "/state" && request.method === "GET") {
      const state = this.reconcileExpiry(Date.now());
      const ensureAliasFor = (url.searchParams.get("ensureAliasFor") ?? "").trim();
      const expectedRoomId = (url.searchParams.get("roomId") ?? "").trim();
      if (
        state &&
        ensureAliasFor &&
        (!expectedRoomId || state.roomId === expectedRoomId) &&
        !state.publicAliases?.[ensureAliasFor]
      ) {
        opaqueRoomUserId(state, ensureAliasFor);
        this.ctx.storage.sql.exec(
          `INSERT INTO room (id, state_json) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
          JSON.stringify(state)
        );
      }
      return Response.json({ state });
    }
    if (url.pathname === "/command" && request.method === "POST") {
      const cmd = (await request.json()) as RoomCommand;
      const result = await this.executeCommand(cmd);
      return Response.json(result);
    }
    const profileRes = await handleProfileStoreRequest(this.ctx.storage.sql, url, request);
    if (profileRes) return profileRes;
    return new Response("Not Found", { status: 404 });
  }

  private async handleOpen(
    cmd: Extract<RoomCommand, { type: "open" }>
  ): Promise<RoomCommandResponse> {
    const now = Date.now();
    if (this.openingPromise) {
      if (this.openingInteractionId === cmd.interactionId) {
        return this.openingPromise;
      }
      const conflict: RoomCommandResponse = {
        ok: false,
        reply: "A map board is already being opened in this channel."
      };
      this.recordSeen(cmd.interactionId, conflict, now);
      return conflict;
    }

    const work = this.executeOpenUnlocked(cmd, now);
    this.openingInteractionId = cmd.interactionId;
    this.openingPromise = work;
    try {
      return await work;
    } finally {
      this.openingInteractionId = null;
      this.openingPromise = null;
    }
  }

  private async postBoardWithAmbiguousRetry(
    channelId: string,
    payload: DiscordMessagePayload,
    file?: FileUpload
  ): Promise<DiscordMessageResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.discord.createChannelMessage(channelId, payload, file);
      } catch (err) {
        const isClientError =
          err instanceof DiscordApiError && err.status >= 400 && err.status < 500;
        if (attempt === 0 && !isClientError) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("Unreachable");
  }

  private directoryClaimExpiry(): number | null {
    const rows = this.ctx.storage.sql
      .exec<{ expires_at: number }>("SELECT expires_at FROM directory_claim WHERE id = 1")
      .toArray();
    return rows[0]?.expires_at ?? null;
  }

  private saveDirectoryClaimExpiry(expiresAt: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO directory_claim (id, expires_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at`,
      expiresAt
    );
  }

  /** Claim or renew the board's code. "error" means the directory gave no answer. */
  private async requestDirectoryClaim(room: RoomState): Promise<"claimed" | "taken" | "error"> {
    try {
      const directory = this.env.MAP_ROOMS.get(this.env.MAP_ROOMS.idFromName("global:web_directory"));
      const res = await directory.fetch("https://room.internal/directory/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: room.webCode,
          doName: `${room.guildId}:${room.channelId}`,
          roomId: room.roomId,
          expiresAt: room.expiresAt
        })
      });
      if (!res.ok) {
        console.error("Room code claim failed:", res.status);
        return "error";
      }
      return ((await res.json()) as { claimed?: boolean }).claimed === false ? "taken" : "claimed";
    } catch (err) {
      console.error("Room code claim failed:", err);
      return "error";
    }
  }

  /**
   * Claim the new board's code, swapping in another while a different room holds it.
   * An unreachable directory gets a long code instead of blocking `/map open`.
   */
  private async claimDiscordCode(room: RoomState): Promise<boolean> {
    this.saveDirectoryClaimExpiry(room.expiresAt);
    for (let attempt = 0; attempt < ROOM_CODE_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        room.webCode = generateDiscordRoomCode();
        this.saveState(room);
      }
      const outcome = await this.requestDirectoryClaim(room);
      if (outcome === "claimed") return true;
      if (outcome === "error") {
        room.webCode = generateDiscordRoomCode(8);
        this.saveState(room);
        return true;
      }
    }
    return false;
  }

  /** Actions extend a board's life without touching the directory, so renew its row from the alarm. */
  private async refreshDirectoryClaim(now: number): Promise<void> {
    const published = this.directoryClaimExpiry();
    if (published === null || now < published) return;
    const state = this.loadState();
    if (!state || state.status !== "active" || state.source === "web" || !state.webCode) return;
    const outcome = await this.requestDirectoryClaim(state);
    // The directory retains the code throughout the recovery window, leaving time for retries.
    this.saveDirectoryClaimExpiry(outcome === "error" ? now + 10 * 60_000 : state.expiresAt);
  }

  private async executeOpenUnlocked(
    cmd: Extract<RoomCommand, { type: "open" }>,
    now: number
  ): Promise<RoomCommandResponse> {
    let existing = this.reconcileExpiry(now);
    if (existing && existing.status === "opening") {
      const conflict: RoomCommandResponse = {
        ok: false,
        reply: "A map board is already being opened in this channel."
      };
      this.recordSeen(cmd.interactionId, conflict, Date.now());
      return conflict;
    }

    if (existing && existing.status === "active") {
      if (existing.messageId) {
        const exists = await this.discord.checkMessageExists(existing.channelId, existing.messageId);
        existing = this.reconcileExpiry(Date.now());
        if (existing && existing.status === "active") {
          if (exists === "missing") {
            const staleMsgId = existing.messageId;
            this.ctx.storage.transactionSync(() => {
              this.saveState(expireRoom(existing!, Date.now()));
              if (staleMsgId) {
                this.ctx.storage.sql.exec(
                  "DELETE FROM pending_edits WHERE message_id = ?",
                  staleMsgId
                );
              }
            });
          } else {
            const jump = `https://discord.com/channels/${existing.guildId}/${existing.channelId}/${existing.messageId}`;
            const extra =
              exists === "exists"
                ? "End it first or open a Discord thread for a second map."
                : "If that board was deleted, have the Leader or a Mod run `/map close` (grant **Read Message History** for auto-recovery).";
            const res: RoomCommandResponse = {
              ok: false,
              reply: `There is already an active map (**${existing.mapName} Ch. ${existing.ch}**) in this channel: ${jump}\n${extra}`
            };
            this.recordSeen(cmd.interactionId, res, Date.now());
            return res;
          }
        }
      } else {
        const res: RoomCommandResponse = {
          ok: false,
          reply: `There is already an active map (**${existing.mapName} Ch. ${existing.ch}**) in this channel. End it first or open a Discord thread for a second map.`
        };
        this.recordSeen(cmd.interactionId, res, Date.now());
        return res;
      }
    }

    const reservation: RoomState = {
      ...createRoom({
        roomId: cmd.roomId,
        guildId: cmd.guildId,
        channelId: cmd.channelId,
        mapSlug: cmd.mapSlug,
        mapName: cmd.mapName,
        shortName: cmd.shortName,
        ch: cmd.ch,
        world: cmd.world,
        spots: cmd.spots,
        creator: cmd.creator,
        now: Date.now(),
        status: "opening"
      }),
      // Set now, so a board still opening, or one that failed to post, never matches the channel's legacy code
      webCode: generateDiscordRoomCode()
    };
    // Sockets opened with the previous room's code must not follow this one; reconnecting re-checks the code
    for (const ws of this.ctx.getWebSockets?.() ?? []) {
      try {
        ws.close(1012, "Room replaced");
      } catch {
        // Already closed
      }
    }
    this.saveState(reservation);

    if (!(await this.claimDiscordCode(reservation))) {
      this.saveState(expireRoom(reservation, Date.now()));
      return { ok: false, reply: "Could not create a room code. Please try again." };
    }

    const activeView: RoomState = {
      ...reservation,
      source: "discord",
      discordLinked: true,
      status: "active"
    };
    const [file, monsterIds] = await Promise.all([
      cmd.canAttachFiles === false ? undefined : this.tryRenderBoardImage(activeView),
      this.roomEmojis.get(this.env, activeView.mapSlug)
    ]);
    const payload = buildBoardPayload(activeView, {
      monsterIds,
      attachmentFilename: file?.filename
    });
    payload.nonce = cmd.interactionId;
    payload.enforce_nonce = true;

    let posted: DiscordMessageResult;
    let postedWithImage = Boolean(file);
    let imageCooldown = IMAGE_RETRY_COOLDOWN_MS;
    try {
      posted = await this.postBoardWithAmbiguousRetry(activeView.channelId, payload, file);
    } catch (err) {
      // Share the same non-404/429 4xx image fallback predicate as PATCH (covers 400, 403, 413, etc.)
      if (file && isRecoverableImage4xx(err)) {
        logImageFallback(err);
        imageCooldown = imageCooldownMs(err);
        try {
          const textPayload = buildBoardPayload(activeView, { monsterIds });
          textPayload.nonce = cmd.interactionId;
          textPayload.enforce_nonce = true;
          posted = await this.postBoardWithAmbiguousRetry(activeView.channelId, textPayload);
          postedWithImage = false;
        } catch (err2) {
          this.saveState(expireRoom(reservation, Date.now()));
          const msg =
            err2 instanceof DiscordApiError && err2.status === 403
              ? "Missing permission to post in this channel (need View Channel and Send Messages / Send Messages in Threads)."
              : "Failed to post the map board to Discord. Please try again.";
          return { ok: false, reply: msg };
        }
      } else {
        this.saveState(expireRoom(reservation, Date.now()));
        const msg =
          err instanceof DiscordApiError && err.status === 403
            ? "Missing permission to post in this channel (need View Channel and Send Messages / Send Messages in Threads)."
            : "Failed to post the map board to Discord. Please try again.";
        return { ok: false, reply: msg };
      }
    }

    const finishedAt = Date.now();
    const initialImageRetryAfter =
      cmd.canAttachFiles === false || (file && !postedWithImage)
        ? finishedAt + imageCooldown
        : 0;
    activeView.messageId = posted.id;
    activeView.lastAttachmentId = postedWithImage ? posted.attachmentId : null;
    activeView.lastAttachmentFilename =
      postedWithImage && posted.attachmentId
        ? (posted.attachmentFilename ?? file?.filename ?? null)
        : null;
    activeView.lastRenderedVisualRevision =
      postedWithImage && posted.attachmentId ? activeView.visualRevision : 0;

    this.lastBoardActivityAt = finishedAt;
    const res: RoomCommandResponse = {
      ok: true,
      reply: `Opened **${activeView.mapName}** (Ch. ${activeView.ch} · ${activeView.world}).`
    };
    this.ctx.storage.transactionSync(() => {
      this.saveState(activeView);
      this.saveMessageAttachment(
        posted.id,
        activeView.lastAttachmentId,
        activeView.lastAttachmentFilename,
        activeView.lastRenderedVisualRevision,
        finishedAt,
        initialImageRetryAfter
      );
      this.recordSeen(cmd.interactionId, res, finishedAt);
    });
    await this.rescheduleAlarm();
    return res;
  }

  private async handleAttachDiscord(
    cmd: Extract<RoomCommand, { type: "attach_discord" }>
  ): Promise<RoomCommandResponse> {
    const now = Date.now();
    const existing = this.reconcileExpiry(now);
    if (!existing || existing.status !== "active") {
      return {
        ok: false,
        reply: "That MapleLounge web room is no longer active or has expired."
      };
    }
    if (existing.messageId && existing.channelId && existing.channelId !== "web") {
      const jump =
        existing.guildId && existing.guildId !== "web"
          ? ` https://discord.com/channels/${existing.guildId}/${existing.channelId}/${existing.messageId}`
          : "";
      return {
        ok: false,
        reply: `This room is already synced to a Discord channel.${jump}`
      };
    }

    const previewState: RoomState = {
      ...existing,
      guildId: cmd.guildId,
      channelId: cmd.channelId,
      discordLinked: true
    };
    const [file, monsterIds] = await Promise.all([
      cmd.canAttachFiles === false ? undefined : this.tryRenderBoardImage(previewState),
      this.roomEmojis.get(this.env, previewState.mapSlug)
    ]);
    const payload = buildBoardPayload(previewState, {
      monsterIds,
      attachmentFilename: file?.filename
    });
    payload.nonce = cmd.interactionId;
    payload.enforce_nonce = true;

    let posted: DiscordMessageResult;
    let postedWithImage = Boolean(file);
    let imageCooldown = IMAGE_RETRY_COOLDOWN_MS;
    try {
      posted = await this.postBoardWithAmbiguousRetry(cmd.channelId, payload, file);
    } catch (err) {
      if (file && isRecoverableImage4xx(err)) {
        logImageFallback(err);
        imageCooldown = imageCooldownMs(err);
        try {
          const textPayload = buildBoardPayload(previewState, { monsterIds });
          textPayload.nonce = cmd.interactionId;
          textPayload.enforce_nonce = true;
          posted = await this.postBoardWithAmbiguousRetry(cmd.channelId, textPayload);
          postedWithImage = false;
        } catch (err2) {
          const msg =
            err2 instanceof DiscordApiError && err2.status === 403
              ? "Missing permission to post in this channel (need View Channel and Send Messages / Send Messages in Threads)."
              : "Failed to post the synced queue board to Discord. Please try again.";
          return { ok: false, reply: msg };
        }
      } else {
        const msg =
          err instanceof DiscordApiError && err.status === 403
            ? "Missing permission to post in this channel (need View Channel and Send Messages / Send Messages in Threads)."
            : "Failed to post the synced queue board to Discord. Please try again.";
        return { ok: false, reply: msg };
      }
    }

    const finishedAt = Date.now();
    const latest = this.reconcileExpiry(finishedAt);
    if (!latest || latest.status !== "active" || (latest.messageId && latest.channelId !== "web")) {
      await this.discord.deleteChannelMessage(cmd.channelId, posted.id).catch(() => {});
      return {
        ok: false,
        reply:
          latest && latest.messageId
            ? "This room was already synced to Discord."
            : "That MapleLounge web room closed before syncing completed."
      };
    }

    const initialImageRetryAfter =
      cmd.canAttachFiles === false || (file && !postedWithImage)
        ? finishedAt + imageCooldown
        : 0;
    this.lastBoardActivityAt = finishedAt;
    const mutatedDuringPost = latest.revision !== existing.revision;
    const attached: RoomState = {
      ...latest,
      guildId: cmd.guildId,
      channelId: cmd.channelId,
      messageId: posted.id,
      discordLinked: true,
      revision: latest.revision + 1,
      updatedAt: finishedAt,
      expiresAt: finishedAt + ROOM_TTL_MS,
      lastAttachmentId: postedWithImage ? posted.attachmentId : null,
      lastAttachmentFilename:
        postedWithImage && posted.attachmentId
          ? (posted.attachmentFilename ?? file?.filename ?? null)
          : null,
      lastRenderedVisualRevision:
        postedWithImage && posted.attachmentId ? existing.visualRevision : 0
    };

    const res: RoomCommandResponse = {
      ok: true,
      reply: `Synced **${attached.mapName}** (Ch. ${attached.ch} · ${attached.world}) with Discord!`,
      state: attached
    };
    this.ctx.storage.transactionSync(() => {
      this.saveState(attached);
      this.saveMessageAttachment(
        posted.id,
        attached.lastAttachmentId,
        attached.lastAttachmentFilename,
        attached.lastRenderedVisualRevision,
        finishedAt,
        initialImageRetryAfter
      );
      if (mutatedDuringPost) {
        this.enqueueBoardEdit(attached, finishedAt);
      }
      this.recordSeen(cmd.interactionId, res, finishedAt);
    });
    if (mutatedDuringPost) {
      this.ctx.waitUntil(
        this.armRecoveryAndSync(finishedAt).catch((err) => {
          console.error("Post-attach resync failed:", err);
        })
      );
    }
    await this.rescheduleAlarm();
    return res;
  }

  private async executeCommand(cmd: RoomCommand): Promise<RoomCommandResponse> {
    const now = Date.now();
    const cached = this.lookupSeen(cmd.interactionId);
    if (cached) return cached;

    if (cmd.type === "open") {
      return this.handleOpen(cmd);
    }

    if (cmd.type === "attach_discord") {
      return this.handleAttachDiscord(cmd);
    }

    if (cmd.type === "open_web") {
      const existing = this.reconcileExpiry(now);
      // Closed rooms too: their 24h signed tokens would otherwise open the new room
      if (existing) {
        return {
          ok: false,
          reply: "A room with that code is already in use.",
          codeTaken: true
        };
      }
      const created = createRoom({
        roomId: cmd.roomId,
        guildId: "web",
        channelId: cmd.webCode,
        mapSlug: cmd.mapSlug,
        mapName: cmd.mapName,
        shortName: cmd.shortName,
        ch: cmd.ch,
        world: cmd.world,
        spots: cmd.spots,
        creator: cmd.creator,
        now,
        status: "active"
      });
      created.source = "web";
      created.webCode = cmd.webCode;
      // Sockets left from a purged room must not follow this one
      for (const ws of this.ctx.getWebSockets?.() ?? []) {
        try {
          ws.close(1012, "Room replaced");
        } catch {
          // Already closed
        }
      }
      const res: RoomCommandResponse = {
        ok: true,
        reply: `Opened **${created.mapName}** (Ch. ${created.ch} · ${created.world}).`,
        state: created
      };
      this.ctx.storage.transactionSync(() => {
        this.saveState(created);
        this.recordSeen(cmd.interactionId, res, now);
      });
      await this.rescheduleAlarm();
      return res;
    }

    if (cmd.type === "refresh_user") {
      const current = this.reconcileExpiry(now);
      if (!current || current.status !== "active" || (cmd.roomId && current.roomId !== cmd.roomId)) {
        return { ok: true, reply: "No active board to refresh." };
      }
      const outcome = refreshUserInRoom(current, cmd.actor, now);
      if (!outcome) {
        return { ok: true, reply: "No changes needed." };
      }
      const res: RoomCommandResponse = { ok: true, reply: outcome.reply };
      this.ctx.storage.transactionSync(() => {
        this.saveState(outcome.state);
        this.enqueueBoardEdit(outcome.state, now);
      });
      this.ctx.waitUntil(
        this.armRecoveryAndSync(now).catch((err) => {
          console.error("Post-refresh sync failed:", err);
        })
      );
      return res;
    }

    const current = this.reconcileExpiry(now);
    // The only command a closed room accepts
    if (cmd.type === "reopen" && current?.status === "closed") {
      return this.handleReopen(cmd, current, now);
    }
    const sourceMessageId = "sourceMessageId" in cmd ? cmd.sourceMessageId : undefined;
    const invalid = this.validateRoomContext(current, cmd.roomId, sourceMessageId);
    if (invalid || !current) {
      if (
        current &&
        current.status === "closed" &&
        sourceMessageId &&
        (current.messageId === sourceMessageId ||
          (current.messageId === null && current.roomId === cmd.roomId))
      ) {
        const adopted: RoomState =
          current.messageId === null ? { ...current, messageId: sourceMessageId } : current;
        this.ctx.storage.transactionSync(() => {
          if (current.messageId === null) this.saveState(adopted);
          this.enqueueBoardEdit(adopted, now);
        });
        this.ctx.waitUntil(
          this.armRecoveryAndSync(now).catch((err) => console.error("Closed board resync failed:", err))
        );
      }
      const res: RoomCommandResponse = {
        ok: false,
        reply: invalid ?? "No active map queue in this channel."
      };
      this.recordSeen(cmd.interactionId, res, now);
      return res;
    }

    if (cmd.type === "manager_access") {
      if (cmd.expectedVersion !== current.managerVersion) {
        return { ok: false, reply: "Manager access changed. Try again." };
      }
      if (cmd.operation === "manager_redeem") {
        if (!current.managerVersion || !cmd.discordId || cmd.discordId !== cmd.actor.id) {
          return { ok: false, reply: "Invalid or expired Manager Code." };
        }
        current.managerDiscordIds = [...new Set([...(current.managerDiscordIds ?? []), cmd.discordId])];
        this.saveState(current, false);
        return { ok: true, reply: "Manager access granted.", state: current };
      }
      if (!canManageRoom(current, cmd.actor, cmd.isMod)) {
        return { ok: false, reply: "Only the Party Leader or a Mod can change Manager Codes." };
      }
      if (cmd.operation !== "manager_share" || !current.managerVersion) {
        delete current.managerDiscordIds;
        if (cmd.operation === "manager_revoke") delete current.managerVersion;
        else current.managerVersion = crypto.randomUUID();
        current.revision++;
        this.saveState(current);
      }
      return { ok: true, reply: cmd.operation === "manager_revoke" ? "Manager access revoked." : "Manager Code ready.", state: current };
    }

    // Check against the live generation at mutation time, including after any slow IGN lookup.
    // Only the operational commands below may use this capability. Never change the caller's Mod flag.
    const operatorId = "actor" in cmd && typeof cmd.actor === "object" ? cmd.actor?.id : undefined;
    const delegated = managerActions.has(cmd.type) && Boolean(current.managerVersion &&
      (current.managerVersion === cmd.managerGrantVersion || (operatorId && discordManager(current, operatorId))));

    if (cmd.type === "bump") {
      const canBump = canManageRoom(current, cmd.actor ?? cmd.actorId, cmd.isMod);
      if (!canBump) {
        const res: RoomCommandResponse = {
          ok: false,
          reply: "Only the Party Leader or a Mod can bump the board."
        };
        this.recordSeen(cmd.interactionId, res, now);
        return res;
      }
      const res: RoomCommandResponse = { ok: true, reply: "Moved the live board to the bottom." };
      this.stickyBumpRequested = true;
      this.bumpImageRetryRequested = true;
      this.ctx.storage.transactionSync(() => {
        this.enqueueBoardEdit(current, now);
        this.recordSeen(cmd.interactionId, res, now);
      });
      this.ctx.waitUntil(
        this.armRecoveryAndSync(now).catch((err) => {
          console.error("Sticky bump sync failed:", err);
        })
      );
      return res;
    }

    // Discord select menus carry public aliases rather than real user IDs
    if ("targetUserId" in cmd && cmd.targetUserId) {
      cmd.targetUserId = resolveRealRoomUserId(current, cmd.targetUserId);
    }

    // An old button must not silently override a newly delayed start.
    if ((cmd.type === "fill" || cmd.type === "seat_move") && cmd.targetUserId && !cmd.allowEarly &&
        (cmd.type === "fill" || !current.spots.some(s => s.occupant?.id === cmd.targetUserId)) &&
        current.queue.some(q => q.user.id === cmd.targetUserId && (q.availableAt ?? 0) > now)) {
      return { ok: false, reply: "That player starts later. Check their availability and select an early action to proceed." };
    }

    let outcome: StateOutcome;
    switch (cmd.type) {
      case "adopt_guest": {
        const adopted = adoptGuestSeat(current, cmd.actor, now);
        if (!adopted) {
          const res: RoomCommandResponse = {
            ok: true,
            reply: "No matching guest slot to link.",
            state: current,
            adopted: false
          };
          this.recordSeen(cmd.interactionId, res, now);
          return res;
        }
        outcome = adopted;
        break;
      }
      case "join":
        outcome = joinQueue(current, cmd.actor, now, cmd.preferredSpots, cmd.trainMinutes, cmd.availableAt);
        break;
      case "set_eta": {
        const actor = cmd.actor ?? cmd.actorId;
        const canEditOthers = cmd.isMod || delegated;
        let spotIndex = cmd.spotIndex ?? -1;
        if (cmd.targetUserId) {
          if (!canManageRoom(current, actor, canEditOthers)) {
            outcome = { ok: false, error: "Only the current Leader or a Mod can manage players." };
            break;
          }
          const seat = current.spots.find((s) => s.occupant?.id === cmd.targetUserId);
          if (!seat) {
            outcome = { ok: false, error: "That player is no longer seated." };
            break;
          }
          spotIndex = seat.index;
        }
        const expected = cmd.expectedOccupantId
          ? resolveRealRoomUserId(current, cmd.expectedOccupantId)
          : undefined;
        outcome = setSpotEta(current, spotIndex, cmd.minutes, actor, canEditOthers, now, expected);
        break;
      }
      case "set_pref":
        outcome = updateQueuePreference(
          current,
          cmd.actorId,
          cmd.preferredSpots,
          now,
          cmd.trainMinutes,
          cmd.availableAt
        );
        break;
      case "set_guest_train": {
        if (!canManageRoom(current, cmd.actor, cmd.isMod || delegated)) {
          outcome = { ok: false, error: "Only the Party Leader or a Mod can set guest training times." };
        } else if (!isGuestUserId(cmd.targetUserId) || !current.queue.some(q => q.user.id === cmd.targetUserId)) {
          outcome = { ok: false, error: "That guest is no longer waiting. Check the roster." };
        } else {
          outcome = updateQueuePreference(current, cmd.targetUserId, undefined, now, cmd.trainMinutes, cmd.availableAt);
          if (outcome.ok) outcome.reply = cmd.availableAt !== undefined ? "Guest start time updated." : "Guest training time updated.";
        }
        break;
      }
      case "reorder_queue":
        outcome = reorderQueue(
          current,
          cmd.targetUserId,
          cmd.anchorUserId,
          cmd.position,
          cmd.actor ?? cmd.actorId,
          cmd.isMod || delegated,
          now
        );
        break;
      case "leave":
        outcome = leaveRoom(current, cmd.actor ?? cmd.actorId, now, cmd.scope);
        break;
      case "seat_self": {
        const spot = current.spots[cmd.spotIndex];
        if (!spot || spot.occupant || spot.pendingOffer || !canManageRoom(current, cmd.actor, cmd.isMod) ||
            current.spots.some(s => s.occupant?.id === cmd.actor.id || s.pendingOffer?.user.id === cmd.actor.id) ||
            current.queue.some(q => q.user.id === cmd.actor.id) || firstReadyWaiter(current, spot.index, now)) {
          outcome = { ok: false, error: "Cannot seat yourself here. Check the queue and open spots." };
          break;
        }
        // Reuse normal identity and seat checks in one atomic command, without publishing a temporary waiter.
        const joined = joinQueue(current, cmd.actor, now, [spot.index]);
        outcome = joined.ok ? seatOrMoveUser(joined.state, cmd.actor.id, spot.index, cmd.actor, cmd.isMod, now) : joined;
        break;
      }
      case "fill":
        if (cmd.expectedNext) {
          const spot = current.spots[cmd.spotIndex];
          const first = firstReadyWaiter(current, cmd.spotIndex, now);
          if (!first || resolveRealRoomUserId(current, cmd.expectedNext) !== first.user.id ||
              Boolean(spot?.occupant) !== Boolean(cmd.allowOccupied)) {
            outcome = { ok: false, error: "The queue changed. Check who’s next on the latest board." };
            break;
          }
        }
        outcome = offerSpot(
          current,
          cmd.spotIndex,
          cmd.actor,
          cmd.isMod || delegated,
          now,
          cmd.targetUserId,
          Boolean(cmd.allowOccupied)
        );
        break;
      case "claim":
        outcome = claimSpot(current, cmd.spotIndex, cmd.actor, cmd.isMod || delegated, now);
        break;
      case "request_cover":
        outcome = requestCover(current, cmd.spotIndex, cmd.actor, now);
        break;
      case "seat_move":
        outcome = seatOrMoveUser(
          current,
          cmd.targetUserId,
          cmd.spotIndex,
          cmd.actor ?? cmd.actorId,
          cmd.isMod || delegated,
          now,
          cmd.replacement
        );
        break;
      case "add_guest":
        outcome = addGuestPlayer(
          current,
          cmd.guest,
          cmd.spotIndex,
          cmd.actor ?? cmd.actorId,
          cmd.isMod || delegated,
          now,
          cmd.preferredSpots,
          cmd.trainMinutes,
          cmd.replaceOccupantId,
          cmd.availableAt
        );
        break;
      case "remove":
        outcome = removeUser(current, cmd.targetUserId, cmd.actor ?? cmd.actorId, cmd.isMod || delegated, now, cmd.scope);
        break;
      case "pass_leader": {
        const target = cmd.targetUser ?? cmd.targetUserId;
        outcome = target
          ? passLeader(current, target, cmd.actor ?? cmd.actorId, cmd.isMod, now)
          : { ok: false, error: "No player selected." };
        break;
      }
      case "cancel_leader_claim":
        outcome = cancelLeaderClaim(current, cmd.actor ?? cmd.actorId, cmd.isMod ?? false, now);
        break;
      case "move_to_queue":
        outcome = moveToQueue(
          current,
          cmd.targetUserId,
          cmd.preferredSpots,
          cmd.actor ?? cmd.actorId,
          cmd.isMod || delegated,
          now,
          {
            keepSeat: Boolean(cmd.keepSeat),
            queueOnly: Boolean(cmd.queueOnly),
            mergePrefs: Boolean(cmd.mergePrefs)
          }
        );
        break;
      case "step_down_leader":
        outcome = stepDownLeader(current, cmd.actor ?? cmd.actorId, cmd.isMod, now);
        break;
      case "claim_leader":
        outcome = claimLeader(current, cmd.actor, cmd.isMod, now);
        break;
      case "edit_ch":
        outcome = editChannel(current, cmd.newCh, cmd.actor ?? cmd.actorId, cmd.isMod || delegated, now);
        break;
      case "edit_spots":
        outcome = editSpots(current, cmd.spots, cmd.actor ?? cmd.actorId, cmd.isMod || delegated, now);
        break;
      case "reopen":
        // Closed rooms returned above, so this only explains why nothing happened
        outcome = reopenRoom(current, cmd.actor ?? cmd.actorId, cmd.isMod, now);
        break;
      case "close":
        outcome = closeRoom(current, cmd.actor ?? cmd.actorId, cmd.isMod, now);
        break;
    }

    if (!outcome.ok) {
      const res: RoomCommandResponse = { ok: false, reply: outcome.error };
      this.recordSeen(cmd.interactionId, res, now);
      // Re-evaluate permissions against the room that rejected the write, after any slow lookups.
      return cmd.interactionId.startsWith("web:") ? { ...res, state: current } : res;
    }

    const res: RoomCommandResponse = {
      ok: true,
      reply: outcome.reply,
      state: outcome.state,
      ...(cmd.type === "adopt_guest" ? { adopted: true } : {})
    };
    const hasDiscordBoard = Boolean(
      outcome.state.messageId && outcome.state.channelId && outcome.state.channelId !== "web"
    );

    this.ctx.storage.transactionSync(() => {
      this.saveState(outcome.state);
      if (hasDiscordBoard) {
        this.enqueueBoardEdit(outcome.state, now);
        if (outcome.promoted) {
          this.enqueuePromotionPing(cmd.interactionId, outcome.state, outcome.promoted, now);
        }
        if (!current.pendingLeaderClaim && outcome.state.pendingLeaderClaim) {
          this.enqueueLeaderClaimPing(outcome.state, now);
        }
        if (outcome.coverRequest) {
          this.enqueueCoverPing(outcome.state, outcome.coverRequest, now);
        }
      }
      this.recordSeen(cmd.interactionId, res, now);
    });

    if (hasDiscordBoard) {
      this.ctx.waitUntil(
        this.armRecoveryAndSync(now).catch((err) => {
          console.error("Post-commit sync failed:", err);
        })
      );
    } else {
      await this.rescheduleAlarm();
    }

    return res;
  }

  private async handleReopen(
    cmd: Extract<RoomCommand, { type: "reopen" }>,
    current: RoomState,
    now: number
  ): Promise<RoomCommandResponse> {
    const reject = (reply: string): RoomCommandResponse => {
      const res: RoomCommandResponse = { ok: false, reply };
      this.recordSeen(cmd.interactionId, res, now);
      return res;
    };
    if (current.roomId !== cmd.roomId) return reject("That board is from an older map session.");
    if (cmd.sourceMessageId && current.messageId && current.messageId !== cmd.sourceMessageId) {
      return reject("That button belongs to an outdated board message.");
    }
    // A clicked button proves an ambiguous post did reach Discord
    const closed: RoomState =
      current.messageId === null && cmd.sourceMessageId
        ? { ...current, messageId: cmd.sourceMessageId, source: "discord", discordLinked: true }
        : current;
    const outcome = reopenRoom(closed, cmd.actor ?? cmd.actorId, cmd.isMod, now);
    if (!outcome.ok) return reject(outcome.error);

    const res: RoomCommandResponse = { ok: true, reply: outcome.reply, state: outcome.state };
    this.ctx.storage.transactionSync(() => {
      this.saveState(outcome.state);
      this.enqueueBoardEdit(outcome.state, now);
      this.recordSeen(cmd.interactionId, res, now);
    });
    if (outcome.state.messageId) {
      this.ctx.waitUntil(
        this.armRecoveryAndSync(now).catch((err) => console.error("Reopen sync failed:", err))
      );
    }
    const listed = await this.relistRoom(outcome.state.roomId);
    await this.rescheduleAlarm(now + SYNC_RECOVERY_ALARM_MS);
    return { ...res, state: listed ?? outcome.state };
  }

  /**
   * Put a reopened room back in the web directory. Another room holding its code keeps it,
   * and this one takes a new code.
   */
  private async relistRoom(roomId: string): Promise<RoomState | null> {
    // Re-read after every await: another command may have closed or replaced the room
    const live = (): RoomState | null => {
      const state = this.loadState();
      return state?.status === "active" && state.roomId === roomId ? state : null;
    };
    try {
      let room = live();
      if (!room) return null;
      const isWeb = room.source === "web";
      if (!isWeb && room.webCode) {
        let claimed = false;
        for (let attempt = 0; attempt < ROOM_CODE_ATTEMPTS && !claimed; attempt++) {
          const outcome = await this.requestDirectoryClaim(room);
          room = live();
          if (!room) return null;
          if (outcome === "error") break;
          claimed = outcome === "claimed";
          if (!claimed) {
            room.webCode = generateDiscordRoomCode();
            this.saveState(room);
          }
        }
        this.saveDirectoryClaimExpiry(claimed ? room.expiresAt : Date.now() + 10 * 60_000);
        if (!claimed) return room;
      }
      const code = room.webCode || buildDiscordWebRoomCode(room.guildId, room.channelId);
      const doName = isWeb ? `web:${code}` : `${room.guildId}:${room.channelId}`;
      await upsertDirectoryEntry(this.env, room, code, doName, false);
    } catch (err) {
      console.error("Reopened room could not be listed:", err);
    }
    return live();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.reconcileExpiry(now);
    await this.refreshDirectoryClaim(now);
    await this.refreshLevels();
    const state = this.loadState();
    const due = state && etaRefreshDeadline(state);
    if (state?.messageId && due !== null && due <= now && now >= this.getBlockedUntil()) {
      this.ctx.storage.transactionSync(() => {
        state.etaRefresh = { revision: state.revision, lastAt: now };
        this.saveState(state, false);
        // A pending edit already renders the current countdown at send time.
        if (this.getPendingEditRevision(state.messageId!) === null) this.enqueueBoardEdit(state, now, true);
      });
    }
    await this.triggerSync();
  }
}
