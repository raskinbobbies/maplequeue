import { DurableObject } from "cloudflare:workers";
import type { Env, PresetSpot, RoomState, UserProfile, UserRef, World } from "./types.ts";
import {
  CLOSED_ROOM_PURGE_MS,
  EXPIRY_PING_MAX_AGE_MS,
  MAX_SPOTS,
  OPENING_TIMEOUT_MS,
  PING_TTL_MS,
  SYNC_RECOVERY_ALARM_MS
} from "./types.ts";
import { sanitizeLabel } from "./discord-security.ts";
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
import { isAllowedClassicRankPhotoUrl } from "./classicrank.ts";
import {
  generateVerifyCode,
  MAX_VERIFY_ATTEMPTS,
  VERIFIED_PASS_TTL_MS,
  VERIFY_CODE_TTL_MS
} from "./verify.ts";
import { buildBoardPayload, type DiscordMessagePayload } from "./format.ts";
import {
  createDiscordClient,
  DiscordApiError,
  type DiscordClient,
  type DiscordMessageResult,
  type FileUpload
} from "./discord-api.ts";
import { fetchRoomAvatars } from "./avatars.ts";
import { renderTacticalCardPng } from "./renderer.ts";

export type RoomCommand =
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
    }
  | {
      type: "set_pref";
      interactionId: string;
      roomId: string;
      actorId: string;
      preferredSpots?: number[];
      trainMinutes?: number | null;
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
      type: "fill";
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
      type: "seat_move";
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
      interactionId: string;
      roomId: string;
      guest: UserRef;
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
    };

export interface RoomCommandResponse {
  ok: boolean;
  reply: string;
  state?: RoomState;
  /** Set by `adopt_guest`: false when there was no guest seat to link. */
  adopted?: boolean;
  /** Set by `open_web` when the code's room is still active, so the caller can pick another. */
  codeTaken?: boolean;
}

type PendingEditRow = {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  state_json: string | null;
  legacy_payload_json: string | null;
  next_retry_at: number;
  attempts: number;
};

type LegacyPendingEditRow = {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  payload_json: string;
  next_retry_at: number;
  attempts: number;
};

type MessageAttachmentRow = {
  message_id: string;
  attachment_id: string | null;
  attachment_filename: string | null;
  rendered_visual_revision: number;
  image_retry_after: number;
};

type PendingPingRow = {
  id: string;
  channel_id: string;
  room_id: string;
  spot_index: number;
  user_id: string;
  seated_at: number;
  spot_label: string;
  map_name: string;
  ch: number;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
};

type PendingLeaderPingRow = {
  id: string;
  channel_id: string;
  room_id: string;
  requested_at: number;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
};

type PendingExpiryPingRow = {
  id: string;
  channel_id: string;
  room_id: string;
  spot_index: number;
  offered_name: string;
  /** Null on rows queued before pre-offers existed. */
  offered_user_id: string | null;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
};

const SEEN_RETENTION_MS = 60 * 60 * 1000;
const MAX_SYNC_ATTEMPTS = 5;
const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000, 300000];
const DISCORD_THREAD_ARCHIVED_CODE = 50083;
const MAX_MESSAGE_ATTACHMENT_ROWS = 32;
/** 403 means the channel lacks Attach Files, so retrying on every edit would only spam 403s. */
const IMAGE_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
/** Any other rejected upload is likely transient and must not blank the map for long. */
const IMAGE_TRANSIENT_COOLDOWN_MS = 30 * 1000;

function imageCooldownMs(err: unknown): number {
  return err instanceof DiscordApiError && err.status === 403
    ? IMAGE_RETRY_COOLDOWN_MS
    : IMAGE_TRANSIENT_COOLDOWN_MS;
}

function isRecoverableImage4xx(err: unknown): boolean {
  return (
    err instanceof DiscordApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 404 &&
    err.status !== 429 &&
    err.discordCode !== DISCORD_THREAD_ARCHIVED_CODE
  );
}

function logImageFallback(
  err: unknown,
  context = "Discord image upload rejected; falling back to text-only"
): void {
  if (!(err instanceof DiscordApiError)) return;
  console.error(`${context}:`, {
    status: err.status,
    discordCode: err.discordCode,
    body: err.body.slice(0, 300)
  });
}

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

const MAX_WEB_OWNERS_PER_IGN = 5;
/** Within this long of posting the board or seeing it at the bottom, assume it is still there. */
const STICKY_CHECK_THROTTLE_MS = 12_000;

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
      if (this.hasPendingWork() || existingState?.status === "closed") {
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
    const hadSalt = Boolean(raw.publicSalt);
    const prevAliasCount =
      raw.publicAliases && typeof raw.publicAliases === "object"
        ? Object.keys(raw.publicAliases).length
        : 0;
    const normalized = normalizeRoomState(raw);
    const nextAliasCount = Object.keys(normalized.publicAliases ?? {}).length;
    if (!hadSalt || !raw.publicAliases || nextAliasCount !== prevAliasCount) {
      this.ctx.storage.sql.exec(
        `INSERT INTO room (id, state_json) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
        JSON.stringify(normalized)
      );
    }
    return normalized;
  }

  private saveState(state: RoomState): void {
    if (!state.publicSalt) state.publicSalt = generatePublicSalt();
    ensureRoomAliases(state);
    const normalized = normalizeRoomState(state);
    state.publicAliases = normalized.publicAliases;
    this.ctx.storage.sql.exec(
      `INSERT INTO room (id, state_json) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
      JSON.stringify(normalized)
    );
    this.broadcastState(normalized);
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

  private enqueueBoardEdit(state: RoomState, now: number): void {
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
      JSON.stringify(normalized),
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
    promoted: { user: UserRef; spotIndex: number; spotLabel: string; offerExpiresAt?: number },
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

  private async flushLeaderClaimPings(stickyRepostRooms: Set<string>): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<PendingLeaderPingRow>(
        "SELECT id, channel_id, room_id, requested_at, expires_at, next_retry_at, attempts FROM pending_leader_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        Date.now()
      )
      .toArray();
    const drop = (id: string) =>
      this.ctx.storage.sql.exec("DELETE FROM pending_leader_pings WHERE id = ?", id);

    for (const ping of due) {
      if (Date.now() < this.getBlockedUntil()) return;
      const send = async (): Promise<{ messageId: string; deleteAt: number } | null> => {
        const latest = this.loadState();
        const claim = latest?.pendingLeaderClaim;
        if (
          Date.now() >= ping.expires_at ||
          latest?.roomId !== ping.room_id ||
          latest.status !== "active" ||
          !latest.leaderId ||
          !claim ||
          claim.requestedAt !== ping.requested_at ||
          Date.now() >= claim.expiresAt
        ) {
          return null;
        }
        const leaderRef: UserRef = latest.leader ?? {
          id: latest.leaderId,
          name: latest.leaderName || "Leader",
          ign: latest.leaderName || null,
          avatar: null
        };
        const mentionId = await this.resolveDiscordMentionId(latest.guildId, latest.world, leaderRef);
        const leaderName = latest.leader?.ign || latest.leader?.name || latest.leaderName || "";
        const leaderText = mentionId
          ? `<@${mentionId}>`
          : `**${sanitizeLabel(leaderName, 32) || "Leader"}**`;
        const requesterName =
          sanitizeLabel(claim.requester.ign || claim.requester.name, 32) || "Player";
        const content = `👑 ${leaderText} — **${requesterName}** requested Party Leadership on **${latest.mapName} (Ch. ${latest.ch})**! Transfers <t:${Math.floor(claim.expiresAt / 1000)}:R> unless you click **✋ Keep Leader**.`;
        const messageId = await this.discord.sendNotice(
          ping.channel_id,
          content,
          mentionId ? [mentionId] : [],
          ping.id
        );
        return { messageId, deleteAt: Math.max(Date.now() + 60_000, claim.expiresAt + 60_000) };
      };
      try {
        const sent = await this.withUnarchive(ping.channel_id, send);
        if (sent === null) {
          drop(ping.id);
          continue;
        }
        this.ctx.storage.transactionSync(() => {
          drop(ping.id);
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO pending_deletes (message_id, channel_id, next_retry_at) VALUES (?, ?, ?)",
            sent.messageId,
            ping.channel_id,
            sent.deleteAt
          );
        });
        stickyRepostRooms.add(ping.room_id);
        this.lastBoardActivityAt = 0;
      } catch (err) {
        const status = err instanceof DiscordApiError ? err.status : 0;
        if (err instanceof DiscordApiError && status === 429) {
          const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
          this.ctx.storage.transactionSync(() => {
            this.setBlockedUntil(retryAt);
            this.ctx.storage.sql.exec(
              "UPDATE pending_leader_pings SET next_retry_at = ? WHERE id = ?",
              retryAt,
              ping.id
            );
          });
          return;
        }
        if ((status >= 400 && status < 500) || ping.attempts + 1 >= MAX_SYNC_ATTEMPTS) {
          drop(ping.id);
          console.error("Dropping leader claim ping:", err);
          continue;
        }
        const delayMs = BACKOFF_MS[Math.min(ping.attempts, BACKOFF_MS.length - 1)] ?? 5000;
        this.ctx.storage.sql.exec(
          "UPDATE pending_leader_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
          Date.now() + delayMs,
          ping.attempts + 1,
          ping.id
        );
      }
    }
  }

  /** Queues a Leader notice for each offer on `before` that just expired, since nothing re-offers it. */
  private enqueueExpiryPings(before: RoomState, after: RoomState, now: number): void {
    const { channelId, messageId, roomId } = after;
    if (!messageId || !channelId || channelId === "web") return;
    for (const spot of before.spots) {
      const offer = spot.pendingOffer;
      if (!offer || now < offer.expiresAt) continue;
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

  private async flushExpiryPings(stickyRepostRooms: Set<string>): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<PendingExpiryPingRow>(
        "SELECT id, channel_id, room_id, spot_index, offered_name, offered_user_id, expires_at, next_retry_at, attempts FROM pending_expiry_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        Date.now()
      )
      .toArray();
    const drop = (id: string) =>
      this.ctx.storage.sql.exec("DELETE FROM pending_expiry_pings WHERE id = ?", id);

    for (const ping of due) {
      if (Date.now() < this.getBlockedUntil()) return;
      // Runs again for the retry after an unarchive, which can outlast the deadline or the Leader
      const send = async (): Promise<string | null> => {
        const latest = this.loadState();
        const spot = latest?.spots[ping.spot_index];
        // The offer must still be lapsed when the ping arrives, and someone must be leading
        if (
          Date.now() >= ping.expires_at ||
          latest?.roomId !== ping.room_id ||
          latest.status !== "active" ||
          !latest.leaderId ||
          !spot ||
          spot.pendingOffer ||
          (spot.occupant !== null &&
            (spot.occupant.id === ping.offered_user_id ||
              // Someone was seated since the ping was queued, so the Leader has already acted
              (spot.spotSeatedAt ?? spot.seatedAt ?? 0) >= ping.expires_at - EXPIRY_PING_MAX_AGE_MS))
        ) {
          return null;
        }
        const mentionId = /^\d{15,22}$/.test(latest.leaderId) ? latest.leaderId : null;
        const leaderName = latest.leader?.ign || latest.leader?.name || latest.leaderName || "";
        const leader = mentionId ? `<@${mentionId}>` : `**${sanitizeLabel(leaderName, 32) || "Leader"}**`;
        const content = `⏰ ${leader} — **${ping.offered_name}** didn't claim **${spot.index + 1} · ${sanitizeLabel(spot.label, 24)}** in time.${spot.occupant ? "" : " The spot is open again."}`;
        return this.discord.sendNotice(ping.channel_id, content, mentionId ? [mentionId] : [], ping.id);
      };
      try {
        const messageId = await this.withUnarchive(ping.channel_id, send);
        if (messageId === null) {
          drop(ping.id);
          continue;
        }
        this.ctx.storage.transactionSync(() => {
          drop(ping.id);
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO pending_deletes (message_id, channel_id, next_retry_at) VALUES (?, ?, ?)",
            messageId,
            ping.channel_id,
            Date.now() + PING_TTL_MS
          );
        });
        stickyRepostRooms.add(ping.room_id);
        this.lastBoardActivityAt = 0;
      } catch (err) {
        const status = err instanceof DiscordApiError ? err.status : 0;
        if (err instanceof DiscordApiError && status === 429) {
          const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
          this.ctx.storage.transactionSync(() => {
            this.setBlockedUntil(retryAt);
            this.ctx.storage.sql.exec(
              "UPDATE pending_expiry_pings SET next_retry_at = ? WHERE id = ?",
              retryAt,
              ping.id
            );
          });
          return;
        }
        if ((status >= 400 && status < 500) || ping.attempts + 1 >= MAX_SYNC_ATTEMPTS) {
          drop(ping.id);
          console.error("Dropping offer expiry ping:", err);
          continue;
        }
        const delayMs = BACKOFF_MS[Math.min(ping.attempts, BACKOFF_MS.length - 1)] ?? 5000;
        this.ctx.storage.sql.exec(
          "UPDATE pending_expiry_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
          Date.now() + delayMs,
          ping.attempts + 1,
          ping.id
        );
      }
    }
  }

  /** Removes notices that have been up long enough. */
  private async flushDueDeletes(): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<{ message_id: string; channel_id: string; attempts: number }>(
        "SELECT message_id, channel_id, attempts FROM pending_deletes WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        Date.now()
      )
      .toArray();
    const drop = (messageId: string) =>
      this.ctx.storage.sql.exec("DELETE FROM pending_deletes WHERE message_id = ?", messageId);

    for (const row of due) {
      if (Date.now() < this.getBlockedUntil()) return;
      try {
        await this.withUnarchive(row.channel_id, () =>
          this.discord.deleteChannelMessageOrThrow(row.channel_id, row.message_id)
        );
        drop(row.message_id);
      } catch (err) {
        const status = err instanceof DiscordApiError ? err.status : 0;
        if (err instanceof DiscordApiError && status === 429) {
          const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
          this.ctx.storage.transactionSync(() => {
            this.setBlockedUntil(retryAt);
            this.ctx.storage.sql.exec(
              "UPDATE pending_deletes SET next_retry_at = ? WHERE message_id = ?",
              retryAt,
              row.message_id
            );
          });
          return;
        }
        // 404 means it is already gone; other 4xx will not succeed later either
        if ((status >= 400 && status < 500) || row.attempts + 1 >= MAX_SYNC_ATTEMPTS) {
          drop(row.message_id);
          if (status !== 404) console.error("Giving up deleting a notice:", err);
          continue;
        }
        const delayMs = BACKOFF_MS[Math.min(row.attempts, BACKOFF_MS.length - 1)] ?? 5000;
        this.ctx.storage.sql.exec(
          "UPDATE pending_deletes SET next_retry_at = ?, attempts = ? WHERE message_id = ?",
          Date.now() + delayMs,
          row.attempts + 1,
          row.message_id
        );
      }
    }
  }

  private getDuePendingEdits(now: number): PendingEditRow[] {
    return this.ctx.storage.sql
      .exec<PendingEditRow>(
        "SELECT message_id, channel_id, room_id, revision, state_json, legacy_payload_json, next_retry_at, attempts FROM pending_edits WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        now
      )
      .toArray();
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

  private getDuePendingPings(now: number): PendingPingRow[] {
    return this.ctx.storage.sql
      .exec<PendingPingRow>(
        "SELECT id, channel_id, room_id, spot_index, user_id, seated_at, spot_label, map_name, ch, expires_at, next_retry_at, attempts FROM pending_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        now
      )
      .toArray();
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
    const dRows = this.ctx.storage.sql
      .exec<{ next_retry_at: number }>(
        "SELECT next_retry_at FROM pending_deletes ORDER BY next_retry_at ASC LIMIT 1"
      )
      .toArray();
    const candidates: number[] = [];
    if (xRows[0]) candidates.push(xRows[0].next_retry_at);
    if (lRows[0]) candidates.push(lRows[0].next_retry_at);
    if (dRows[0]) candidates.push(dRows[0].next_retry_at);
    if (eRows[0]) candidates.push(eRows[0].next_retry_at);
    if (pRows[0]) candidates.push(pRows[0].next_retry_at);
    if (candidates.length === 0) return null;
    return Math.max(Math.min(...candidates), this.getBlockedUntil());
  }

  private hasPendingWork(): boolean {
    return this.getEarliestPendingRetry() !== null;
  }

  private async rescheduleAlarm(minPendingAt?: number): Promise<void> {
    const state = this.loadState();
    const deadlines: number[] = [];
    if (state && state.status === "active") {
      deadlines.push(state.expiresAt);
      // The room has outlived its directory row: wake in time to renew it
      const published = this.directoryClaimExpiry();
      if (state.source !== "web" && published !== null && state.expiresAt > published) {
        deadlines.push(published);
      }
      for (const spot of state.spots) {
        if (spot.pendingOffer) {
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

  /** Runs a channel write, unarchiving the thread and retrying once if Discord says it is archived. */
  private async withUnarchive<T>(channelId: string, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err) {
      if (
        err instanceof DiscordApiError &&
        err.status === 400 &&
        err.discordCode === DISCORD_THREAD_ARCHIVED_CODE &&
        (await this.discord.unarchiveThread(channelId))
      ) {
        return await write();
      }
      throw err;
    }
  }

  private async editWithArchivedRecovery(
    entry: PendingEditRow,
    payload: DiscordMessagePayload,
    file?: FileUpload
  ): Promise<DiscordMessageResult> {
    return this.withUnarchive(entry.channel_id, () =>
      this.discord.editChannelMessage(entry.channel_id, entry.message_id, payload, file)
    );
  }

  private async editWithImageFallback(
    entry: PendingEditRow,
    snapshot: RoomState,
    payload: DiscordMessagePayload,
    file: FileUpload | undefined,
    hasImagePayload: boolean
  ): Promise<{
    result: DiscordMessageResult;
    /** The PNG that ended up on the message, if this edit uploaded one. */
    uploadedFile?: FileUpload;
    /** Set when the edit fell back to text-only. */
    imageCooldown?: number;
  }> {
    let imageError: unknown;
    try {
      const result = await this.editWithArchivedRecovery(entry, payload, file);
      return { result, uploadedFile: file };
    } catch (err) {
      if (!hasImagePayload || !isRecoverableImage4xx(err)) throw err;
      imageError = err;
    }

    // A rejected kept attachment (stale ID) says nothing about uploads, so try a fresh PNG first
    if (!file && snapshot.status === "active") {
      logImageFallback(imageError, "keep-attachment PATCH rejected; retrying with fresh PNG");
      const freshFile = await this.tryRenderBoardImage(snapshot);
      if (freshFile) {
        try {
          const fresh = buildBoardPayload(snapshot, { attachmentFilename: freshFile.filename });
          const result = await this.editWithArchivedRecovery(entry, fresh, freshFile);
          return { result, uploadedFile: freshFile };
        } catch (err) {
          if (!isRecoverableImage4xx(err)) throw err;
          imageError = err;
        }
      }
    }

    // Text-only + attachments: [] so queue state is never dropped
    logImageFallback(imageError);
    const textOnly = buildBoardPayload(snapshot, { clearAttachments: true });
    const result = await this.editWithArchivedRecovery(entry, textOnly);
    return { result, imageCooldown: imageCooldownMs(imageError) };
  }

  private async runSyncLoop(): Promise<void> {
    // Hoisted across drain iterations so each message skips a superseded render at most once before sending
    const skippedOnce = new Set<string>();
    const stickyRepostRooms = new Set<string>();
    try {
      do {
        while (this.syncDirty) {
          this.syncDirty = false;
          const now = Date.now();
          if (now < this.getBlockedUntil()) {
            break;
          }

          let hitRateLimit = false;

          // 1. Drain due promotion / soft-claim offer pings FIRST so sticky board repost lands directly below the ping
          const duePings = this.getDuePendingPings(now);
          for (const ping of duePings) {
            if (Date.now() < this.getBlockedUntil()) {
              hitRateLimit = true;
              break;
            }
            const latest = this.loadState();
            const spot = latest?.spots[ping.spot_index];
            const matchesSeated =
              spot?.occupant?.id === ping.user_id && spot?.seatedAt === ping.seated_at;
            const matchesOffer =
              spot?.pendingOffer?.user.id === ping.user_id &&
              spot?.pendingOffer?.offeredAt === ping.seated_at &&
              Date.now() < spot.pendingOffer.expiresAt;
            const stillValid =
              Date.now() < ping.expires_at &&
              latest !== null &&
              latest.roomId === ping.room_id &&
              latest.status === "active" &&
              (matchesSeated || matchesOffer);

            if (!stillValid) {
              this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
              continue;
            }

            try {
              const targetUser = matchesOffer ? spot!.pendingOffer!.user : spot!.occupant;
              const mentionId = await this.resolveDiscordMentionId(latest.guildId, latest.world, targetUser);
              const offerExpiresAt = matchesOffer ? spot!.pendingOffer!.expiresAt : null;
              const spotOccupied = matchesOffer && Boolean(spot!.occupant);
              if (mentionId) {
                await this.discord.sendPromotionPing(
                  ping.channel_id,
                  mentionId,
                  ping.spot_label,
                  latest.mapName,
                  latest.ch,
                  ping.id,
                  false,
                  offerExpiresAt,
                  spotOccupied
                );
              } else {
                const displayName = sanitizeLabel(targetUser?.ign || targetUser?.name || "Player", 32) || "Player";
                const headline = spotOccupied ? "you're up next for" : "your spot is up on";
                const content =
                  offerExpiresAt !== null
                    ? `**${displayName}** ${headline} **${ping.spot_label}** at **${latest.mapName} (Ch. ${latest.ch})**! Claim your spot on MapleLounge (expires <t:${Math.floor(offerExpiresAt / 1000)}:R>).`
                    : `**${displayName}** your spot is up! You're on **${ping.spot_label}** at **${latest.mapName} (Ch. ${latest.ch})**.`;
                await this.discord.sendNotice(ping.channel_id, content, [], ping.id);
              }
              this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
              stickyRepostRooms.add(ping.room_id);
              // The ping now sits below the board, even if this loop ends before reposting it
              this.lastBoardActivityAt = 0;
            } catch (err) {
              if (
                err instanceof DiscordApiError &&
                err.status >= 400 &&
                err.status < 500 &&
                err.status !== 429
              ) {
                this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
                continue;
              }
              if (err instanceof DiscordApiError && err.status === 429) {
                const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
                this.ctx.storage.transactionSync(() => {
                  this.setBlockedUntil(retryAt);
                  this.ctx.storage.sql.exec(
                    "UPDATE pending_pings SET next_retry_at = MAX(next_retry_at, ?) WHERE id = ?",
                    retryAt,
                    ping.id
                  );
                });
                hitRateLimit = true;
                break;
              }
              const nextAttempts = ping.attempts + 1;
              if (nextAttempts >= MAX_SYNC_ATTEMPTS) {
                this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
                console.error("Exhausted retries sending promotion ping:", err);
                continue;
              }
              const delayMs = BACKOFF_MS[Math.min(ping.attempts, BACKOFF_MS.length - 1)] ?? 5000;
              this.ctx.storage.sql.exec(
                "UPDATE pending_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
                Date.now() + delayMs,
                nextAttempts,
                ping.id
              );
            }
          }

          if (!hitRateLimit) {
            await this.flushLeaderClaimPings(stickyRepostRooms);
          }

          if (!hitRateLimit) {
            await this.flushExpiryPings(stickyRepostRooms);
          }

          if (hitRateLimit || Date.now() < this.getBlockedUntil()) {
            break;
          }

          await this.flushDueDeletes();
          if (Date.now() < this.getBlockedUntil()) {
            break;
          }

          // 2. Drain due board edits (with sticky-at-bottom repost when pinged, bumped, or scrolled past)
          const dueEdits = this.getDuePendingEdits(Date.now());
          for (const entry of dueEdits) {
            if (Date.now() < this.getBlockedUntil()) {
              hitRateLimit = true;
              break;
            }

            // Backward-compatible drain for preserved PR 1 legacy pending_edits rows
            if (!entry.state_json && entry.legacy_payload_json) {
              const legacyPayload = JSON.parse(entry.legacy_payload_json) as DiscordMessagePayload;
              try {
                await this.editWithArchivedRecovery(entry, legacyPayload);
                this.ctx.storage.sql.exec(
                  "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                  entry.message_id,
                  entry.revision
                );
              } catch (err) {
                if (err instanceof DiscordApiError && err.status === 404) {
                  this.ctx.storage.sql.exec(
                    "DELETE FROM pending_edits WHERE message_id = ?",
                    entry.message_id
                  );
                  continue;
                }
                if (isRecoverableImage4xx(err)) {
                  this.ctx.storage.sql.exec(
                    "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                    entry.message_id,
                    entry.revision
                  );
                  continue;
                }
                if (err instanceof DiscordApiError && err.status === 429) {
                  const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
                  this.ctx.storage.transactionSync(() => {
                    this.setBlockedUntil(retryAt);
                    this.ctx.storage.sql.exec(
                      "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
                      retryAt,
                      entry.message_id
                    );
                  });
                  hitRateLimit = true;
                  break;
                }
                const nextAttempts = entry.attempts + 1;
                const delayMs = BACKOFF_MS[Math.min(entry.attempts, BACKOFF_MS.length - 1)] ?? 300000;
                this.ctx.storage.sql.exec(
                  "UPDATE pending_edits SET next_retry_at = ?, attempts = ? WHERE message_id = ? AND revision = ?",
                  Date.now() + delayMs,
                  nextAttempts,
                  entry.message_id,
                  entry.revision
                );
              }
              continue;
            }

            if (!entry.state_json) {
              this.ctx.storage.sql.exec(
                "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                entry.message_id,
                entry.revision
              );
              continue;
            }

            const snapshot = normalizeRoomState(JSON.parse(entry.state_json) as RoomState);
            const msgMeta = this.getMessageAttachment(entry.message_id);
            const lastRenderedRev =
              msgMeta?.rendered_visual_revision ?? snapshot.lastRenderedVisualRevision;
            const keepId = msgMeta ? msgMeta.attachment_id : snapshot.lastAttachmentId;
            const keepFilename = msgMeta
              ? msgMeta.attachment_filename
              : snapshot.lastAttachmentFilename;
            const imageRetryAfter = msgMeta?.image_retry_after ?? 0;
            const imageOnCooldown = Date.now() < imageRetryAfter;

            const liveBefore = this.loadState();
            const isCurrentActiveBoard =
              snapshot.status === "active" &&
              liveBefore !== null &&
              liveBefore.status === "active" &&
              liveBefore.roomId === entry.room_id &&
              liveBefore.messageId === entry.message_id;

            const forceRepost =
              isCurrentActiveBoard &&
              (this.stickyBumpRequested || stickyRepostRooms.has(entry.room_id));
            const recentlyActive = Date.now() - this.lastBoardActivityAt < STICKY_CHECK_THROTTLE_MS;
            const checkLatest = isCurrentActiveBoard && !forceRepost && !recentlyActive;

            // Render when reposting fresh board, or when visual state advanced (or missing attachment)
            // Bump is an explicit ask for a fresh board, so it retries the image during the cooldown
            const bumped = isCurrentActiveBoard && this.bumpImageRetryRequested;
            const canRender = snapshot.status === "active" && (!imageOnCooldown || bumped);
            const visualStale =
              snapshot.visualRevision > lastRenderedRev || !keepId || !keepFilename;
            const renderNow = canRender && (forceRepost || visualStale);
            const [latestMsgId, earlyFile] = await Promise.all([
              checkLatest ? this.discord.getLatestChannelMessageId(entry.channel_id) : null,
              renderNow ? this.tryRenderBoardImage(snapshot) : undefined
            ]);
            const shouldStickyRepost =
              forceRepost || (latestMsgId !== null && latestMsgId !== entry.message_id);
            const needsRender = canRender && (shouldStickyRepost || visualStale);

            let file = earlyFile;
            if (needsRender) {
              // Only a board that just turned out to be scrolled up still needs its image
              if (!renderNow) file = await this.tryRenderBoardImage(snapshot);
              const currentPendingRev = this.getPendingEditRevision(entry.message_id);
              if (currentPendingRev === null) {
                continue;
              }
              if (currentPendingRev !== entry.revision && !skippedOnce.has(entry.message_id)) {
                skippedOnce.add(entry.message_id);
                this.syncDirty = true;
                continue;
              }
            }

            // Consumed only once this revision is really being sent, not on a superseded skip
            if (bumped) this.bumpImageRetryRequested = false;

            if (shouldStickyRepost) {
              const postNonce = `${entry.room_id}-b${entry.revision}`;
              const postPayload: DiscordMessagePayload = {
                ...(file
                  ? buildBoardPayload(snapshot, { attachmentFilename: file.filename })
                  : buildBoardPayload(snapshot)),
                nonce: postNonce,
                enforce_nonce: true
              };
              try {
                let posted: DiscordMessageResult;
                let fellBackToTextOnly = false;
                let imageCooldown = 0;
                try {
                  posted = await this.postBoardWithAmbiguousRetry(entry.channel_id, postPayload, file);
                } catch (err) {
                  if (file && isRecoverableImage4xx(err)) {
                    logImageFallback(err);
                    const textOnly: DiscordMessagePayload = {
                      ...buildBoardPayload(snapshot),
                      nonce: postNonce,
                      enforce_nonce: true
                    };
                    posted = await this.postBoardWithAmbiguousRetry(entry.channel_id, textOnly);
                    fellBackToTextOnly = true;
                    imageCooldown = imageCooldownMs(err);
                  } else {
                    throw err;
                  }
                }

                const finishedAt = Date.now();
                const oldMessageId = entry.message_id;
                const uploadedOk = Boolean(file) && !fellBackToTextOnly && Boolean(posted.attachmentId);
                const nextAttId = uploadedOk ? posted.attachmentId : null;
                const nextAttFilename = uploadedOk ? (posted.attachmentFilename ?? file!.filename) : null;
                const nextRenderedRev = uploadedOk ? snapshot.visualRevision : 0;
                const nextImageRetryAfter = fellBackToTextOnly ? finishedAt + imageCooldown : 0;

                this.ctx.storage.transactionSync(() => {
                  this.ctx.storage.sql.exec(
                    "DELETE FROM pending_edits WHERE message_id = ?",
                    oldMessageId
                  );
                  this.saveMessageAttachment(
                    posted.id,
                    nextAttId,
                    nextAttFilename,
                    nextRenderedRev,
                    finishedAt,
                    nextImageRetryAfter
                  );
                  const current = this.loadState();
                  if (current && current.roomId === entry.room_id && current.messageId === oldMessageId) {
                    current.messageId = posted.id;
                    current.lastAttachmentId = nextAttId;
                    current.lastAttachmentFilename = nextAttFilename;
                    current.lastRenderedVisualRevision = nextRenderedRev;
                    this.saveState(current);
                    if (current.revision > entry.revision) {
                      this.enqueueBoardEdit(current, finishedAt);
                      this.syncDirty = true;
                    }
                  }
                });

                this.lastBoardActivityAt = finishedAt;
                this.stickyBumpRequested = false;
                stickyRepostRooms.delete(entry.room_id);
                skippedOnce.delete(oldMessageId);
                if (posted.id !== oldMessageId) {
                  this.ctx.waitUntil(this.discord.deleteChannelMessage(entry.channel_id, oldMessageId));
                }
                continue;
              } catch (err) {
                if (err instanceof DiscordApiError && err.status === 429) {
                  // The bump was only delayed, so it keeps its image retry
                  if (bumped) this.bumpImageRetryRequested = true;
                  const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
                  this.ctx.storage.transactionSync(() => {
                    this.setBlockedUntil(retryAt);
                    this.ctx.storage.sql.exec(
                      "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
                      retryAt,
                      entry.message_id
                    );
                  });
                  hitRateLimit = true;
                  break;
                }
                console.warn("Sticky repost failed; falling back to in-place PATCH:", err);
              }
            }

            let payload: DiscordMessagePayload;
            let clearedImage = false;
            let hasImagePayload = false;

            if (file) {
              payload = buildBoardPayload(snapshot, { attachmentFilename: file.filename });
              hasImagePayload = true;
            } else if (
              // Also covers a failed render: an outdated map beats wiping the one on the card
              keepId &&
              keepFilename &&
              (snapshot.status === "active" || snapshot.visualRevision === lastRenderedRev)
            ) {
              payload = buildBoardPayload(snapshot, {
                keepAttachmentId: keepId,
                keepAttachmentFilename: keepFilename
              });
              hasImagePayload = true;
            } else {
              payload = buildBoardPayload(snapshot, { clearAttachments: true });
              clearedImage = true;
            }

            try {
              const {
                result: edited,
                uploadedFile,
                imageCooldown
              } = await this.editWithImageFallback(
                entry,
                snapshot,
                payload,
                file,
                hasImagePayload
              );
              const finishedAt = Date.now();
              this.ctx.storage.transactionSync(() => {
                this.ctx.storage.sql.exec(
                  "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                  entry.message_id,
                  entry.revision
                );

                // Discord's response is the truth: it may rotate the ID or silently drop the image,
                // and a null here makes the next edit upload a fresh one
                let nextAttId: string | null = null;
                let nextAttFilename: string | null = null;
                let nextRenderedRev = lastRenderedRev;
                let nextImageRetryAfter = imageRetryAfter;

                if (imageCooldown !== undefined) {
                  nextImageRetryAfter = finishedAt + imageCooldown;
                } else if (!clearedImage && edited.attachmentId) {
                  nextAttId = edited.attachmentId;
                  nextAttFilename =
                    edited.attachmentFilename ?? uploadedFile?.filename ?? keepFilename;
                  if (uploadedFile) {
                    nextRenderedRev = Math.max(lastRenderedRev, snapshot.visualRevision);
                    nextImageRetryAfter = 0;
                  }
                }

                this.saveMessageAttachment(
                  entry.message_id,
                  nextAttId,
                  nextAttFilename,
                  nextRenderedRev,
                  finishedAt,
                  nextImageRetryAfter
                );

                const current = this.loadState();
                if (current && current.roomId === entry.room_id && current.messageId === entry.message_id) {
                  current.lastAttachmentId = nextAttId;
                  current.lastAttachmentFilename = nextAttFilename;
                  current.lastRenderedVisualRevision = nextRenderedRev;
                  this.saveState(current);
                }
              });
              // Only a check that saw the board at the bottom may restart the window: edits alone
              // must not keep a buried board from ever being checked
              if (isCurrentActiveBoard && checkLatest && latestMsgId === entry.message_id) {
                this.lastBoardActivityAt = finishedAt;
              }
              skippedOnce.delete(entry.message_id);
            } catch (err) {
              if (err instanceof DiscordApiError && err.status === 404) {
                // Deleted inside the throttle window: redo with the check, which can repost it
                if (isCurrentActiveBoard && !forceRepost && recentlyActive) {
                  this.lastBoardActivityAt = 0;
                  this.syncDirty = true;
                  continue;
                }
                this.ctx.storage.transactionSync(() => {
                  this.ctx.storage.sql.exec(
                    "DELETE FROM pending_edits WHERE message_id = ?",
                    entry.message_id
                  );
                  const current = this.loadState();
                  if (current && current.roomId === entry.room_id && current.status === "active") {
                    this.saveState(expireRoom(current, Date.now()));
                  }
                });
                continue;
              }
              if (
                err instanceof DiscordApiError &&
                err.status >= 400 &&
                err.status < 500 &&
                err.status !== 429
              ) {
                this.ctx.storage.sql.exec(
                  "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                  entry.message_id,
                  entry.revision
                );
                console.error("Permanent 4xx syncing board message:", err);
                continue;
              }
              if (err instanceof DiscordApiError && err.status === 429) {
                const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
                this.ctx.storage.transactionSync(() => {
                  this.setBlockedUntil(retryAt);
                  this.ctx.storage.sql.exec(
                    "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
                    retryAt,
                    entry.message_id
                  );
                });
                hitRateLimit = true;
                break;
              }

              const nextAttempts = entry.attempts + 1;
              const delayMs = BACKOFF_MS[Math.min(entry.attempts, BACKOFF_MS.length - 1)] ?? 300000;
              this.ctx.storage.sql.exec(
                "UPDATE pending_edits SET next_retry_at = ?, attempts = ? WHERE message_id = ? AND revision = ?",
                Date.now() + delayMs,
                nextAttempts,
                entry.message_id,
                entry.revision
              );
            }
          }
        }
        await this.rescheduleAlarm();
      } while (this.syncDirty && Date.now() >= this.getBlockedUntil());
    } finally {
      this.syncInFlight = false;
      this.syncPromise = null;
    }
  }

  /** Prune expired passes and return the live ones, newest first. */
  private verifiedOwnerRows(
    ignLower: string,
    world: string
  ): Array<{ ign: string; owner_id: string; verified_at: number }> {
    this.ctx.storage.sql.exec(
      "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND verified_at <= ?",
      ignLower,
      world,
      Date.now() - VERIFIED_PASS_TTL_MS
    );
    return this.ctx.storage.sql
      .exec<{ ign: string; owner_id: string; verified_at: number }>(
        "SELECT ign, owner_id, verified_at FROM verified_ign_owners WHERE ign_lower = ? AND world = ? ORDER BY verified_at DESC, rowid DESC",
        ignLower,
        world
      )
      .toArray();
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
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
    if (url.pathname === "/directory" && request.method === "GET") {
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM web_rooms WHERE expires_at < ?", now - 3600_000);
      const code = url.searchParams.get("code");
      if (code) {
        const rows = this.ctx.storage.sql
          .exec<{
            code: string;
            do_name: string;
            room_id: string;
            source: string;
            map_slug: string;
            map_name: string;
            short_name: string;
            ch: number;
            world: string;
            active_count: number;
            spot_count: number;
            queue_count: number;
            is_public: number;
            status: string;
            updated_at: number;
            expires_at: number;
          }>("SELECT * FROM web_rooms WHERE code = ? LIMIT 1", code)
          .toArray();
        const r = rows[0];
        return Response.json({
          entry: r
            ? {
                code: r.code,
                doName: r.do_name,
                roomId: r.room_id,
                source: r.source === "web" ? "web" : "discord",
                mapSlug: r.map_slug,
                mapName: r.map_name,
                shortName: r.short_name,
                ch: r.ch,
                world: r.world === "Zenith" ? "Zenith" : "Windia",
                activeCount: r.active_count,
                spotCount: r.spot_count,
                queueCount: r.queue_count,
                isPublic: r.is_public === 1,
                status: r.status === "active" ? "active" : "closed",
                updatedAt: r.updated_at,
                expiresAt: r.expires_at
              }
            : null
        });
      }
      const rows = this.ctx.storage.sql
        .exec<{
          code: string;
          do_name: string;
          room_id: string;
          source: string;
          map_slug: string;
          map_name: string;
          short_name: string;
          ch: number;
          world: string;
          active_count: number;
          spot_count: number;
          queue_count: number;
          is_public: number;
          status: string;
          updated_at: number;
          expires_at: number;
        }>(
          "SELECT * FROM web_rooms WHERE is_public = 1 AND status = 'active' AND expires_at > ? ORDER BY updated_at DESC LIMIT 30",
          now
        )
        .toArray();
      return Response.json({
        rooms: rows.map((r) => ({
          code: r.code,
          doName: r.do_name,
          roomId: r.room_id,
          source: r.source === "web" ? "web" : "discord",
          mapSlug: r.map_slug,
          mapName: r.map_name,
          shortName: r.short_name,
          ch: r.ch,
          world: r.world === "Zenith" ? "Zenith" : "Windia",
          activeCount: r.active_count,
          spotCount: r.spot_count,
          queueCount: r.queue_count,
          isPublic: r.is_public === 1,
          status: "active",
          updatedAt: r.updated_at,
          expiresAt: r.expires_at
        }))
      });
    }
    if (url.pathname === "/directory/claim" && request.method === "POST") {
      const b = (await request.json()) as {
        code?: string;
        doName?: string;
        roomId?: string;
        expiresAt?: number;
      };
      if (!b?.code || !b.doName || !b.roomId) {
        return new Response("Invalid directory claim", { status: 400 });
      }
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM web_rooms WHERE expires_at < ?", now - 3600_000);
      // Check and insert run with no await between them, so two boards cannot claim one code.
      // Any row counts as taken: its expiry can lag behind a room that is still in use.
      const holder = this.ctx.storage.sql
        .exec<{ do_name: string }>("SELECT do_name FROM web_rooms WHERE code = ? LIMIT 1", b.code)
        .toArray()[0];
      if (holder) {
        if (holder.do_name !== b.doName) return Response.json({ claimed: false });
        this.ctx.storage.sql.exec(
          "UPDATE web_rooms SET expires_at = MAX(expires_at, ?) WHERE code = ?",
          b.expiresAt ?? now + 86_400_000,
          b.code
        );
        return Response.json({ claimed: true });
      }
      // 'reserved' reads back as closed until the open board upserts its real entry
      this.ctx.storage.sql.exec(
        `INSERT INTO web_rooms (
           code, do_name, room_id, source, map_slug, map_name, short_name,
           ch, world, active_count, spot_count, queue_count, is_public, status, updated_at, expires_at
         ) VALUES (?, ?, ?, 'discord', 'custom', 'Map', 'Map', 1, 'Windia', 0, 1, 0, 0, 'reserved', ?, ?)`,
        b.code,
        b.doName,
        b.roomId,
        now,
        b.expiresAt ?? now + 86_400_000
      );
      return Response.json({ claimed: true });
    }
    if (url.pathname === "/directory" && request.method === "PUT") {
      const b = (await request.json()) as {
        code?: string;
        doName?: string;
        roomId?: string;
        source?: string;
        mapSlug?: string;
        mapName?: string;
        shortName?: string;
        ch?: number;
        world?: string;
        activeCount?: number;
        spotCount?: number;
        queueCount?: number;
        isPublic?: boolean;
        status?: string;
        updatedAt?: number;
        expiresAt?: number;
      };
      if (!b?.code || !b.doName || !b.roomId) {
        return new Response("Invalid directory entry", { status: 400 });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO web_rooms (
           code, do_name, room_id, source, map_slug, map_name, short_name,
           ch, world, active_count, spot_count, queue_count, is_public, status, updated_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           room_id = excluded.room_id,
           source = excluded.source,
           map_slug = excluded.map_slug,
           map_name = excluded.map_name,
           short_name = excluded.short_name,
           ch = excluded.ch,
           world = excluded.world,
           active_count = excluded.active_count,
           spot_count = excluded.spot_count,
           queue_count = excluded.queue_count,
           is_public = excluded.is_public,
           status = excluded.status,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at
         WHERE web_rooms.do_name = excluded.do_name`,
        b.code,
        b.doName,
        b.roomId,
        b.source === "web" ? "web" : "discord",
        b.mapSlug ?? "custom",
        b.mapName ?? "Map",
        b.shortName ?? "Map",
        b.ch ?? 1,
        b.world === "Zenith" ? "Zenith" : "Windia",
        b.activeCount ?? 0,
        b.spotCount ?? 1,
        b.queueCount ?? 0,
        b.isPublic ? 1 : 0,
        b.status === "active" ? "active" : "closed",
        b.updatedAt ?? Date.now(),
        b.expiresAt ?? Date.now() + 86_400_000
      );
      return Response.json({ ok: true });
    }
    if (url.pathname === "/verified-ign" && request.method === "GET") {
      const ign = (url.searchParams.get("ign") ?? "").trim();
      const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
      if (!ign) return Response.json({ record: null });
      const rows = this.verifiedOwnerRows(ign.toLowerCase(), world);
      const latest = rows[0];
      return Response.json({
        record: latest
          ? {
              ign: latest.ign,
              world,
              ownerId: latest.owner_id,
              ownerIds: rows.map((r) => r.owner_id),
              verifiedAt: latest.verified_at
            }
          : null
      });
    }
    if (url.pathname === "/verified-ign" && request.method === "PUT") {
      const b = (await request.json()) as {
        ign?: string;
        world?: string;
        ownerId?: string;
        verifiedAt?: number;
        force?: boolean;
        requireOwnerId?: string;
      };
      const ign = String(b?.ign ?? "").trim();
      const world = b?.world === "Zenith" ? "Zenith" : "Windia";
      const ownerId = String(b?.ownerId ?? "").trim();
      if (!ign || !ownerId) return new Response("Invalid verified IGN", { status: 400 });
      const ignLower = ign.toLowerCase();
      const verifiedAt = typeof b.verifiedAt === "number" ? b.verifiedAt : Date.now();
      // Callers only claim after the player proved control of the character
      const granted = this.ctx.storage.transactionSync(() => {
        const current = this.verifiedOwnerRows(ignLower, world);
        // A delegated claim is only as good as the owner it is delegated from
        if (b.requireOwnerId && !current.some((row) => row.owner_id === b.requireOwnerId)) return false;
        if (b.force) {
          this.ctx.storage.sql.exec(
            "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ?",
            ignLower,
            world
          );
        } else if (ownerId.startsWith("discord:")) {
          this.ctx.storage.sql.exec(
            "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id LIKE 'discord:%' AND owner_id != ?",
            ignLower,
            world,
            ownerId
          );
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO verified_ign_owners (ign_lower, world, owner_id, ign, verified_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(ign_lower, world, owner_id) DO UPDATE SET
             ign = excluded.ign,
             verified_at = excluded.verified_at`,
          ignLower,
          world,
          ownerId,
          ign,
          verifiedAt
        );
        if (ownerId.startsWith("web:")) {
          const others = this.verifiedOwnerRows(ignLower, world).filter(
            (r) => r.owner_id.startsWith("web:") && r.owner_id !== ownerId
          );
          for (const evicted of others.slice(MAX_WEB_OWNERS_PER_IGN - 1)) {
            this.ctx.storage.sql.exec(
              "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id = ?",
              ignLower,
              world,
              evicted.owner_id
            );
          }
        }
        return true;
      });
      if (!granted) {
        return Response.json(
          { ok: false, code: "HANDOFF_REVOKED", error: "That Discord account is no longer verified for this character." },
          { status: 403 }
        );
      }
      const ownerIds = this.verifiedOwnerRows(ignLower, world).map((r) => r.owner_id);
      return Response.json({ ok: true, record: { ign, world, ownerId, ownerIds, verifiedAt } });
    }
    if (url.pathname === "/verified-ign" && request.method === "DELETE") {
      const ign = (url.searchParams.get("ign") ?? "").trim();
      const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
      const ownerId = (url.searchParams.get("ownerId") ?? "").trim();
      const force = url.searchParams.get("force") === "1";
      const all = url.searchParams.get("all") === "1";
      if (all && ownerId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM verified_ign_owners WHERE owner_id = ?",
          ownerId
        );
        return Response.json({ ok: true });
      }
      if (!ign) return new Response("Missing ign", { status: 400 });
      if (force) {
        this.ctx.storage.sql.exec(
          "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ?",
          ign.toLowerCase(),
          world
        );
      } else if (ownerId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id = ?",
          ign.toLowerCase(),
          world,
          ownerId
        );
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/verify-challenge" && request.method === "POST") {
      const b = (await request.json()) as {
        ownerId?: string;
        ign?: string;
        world?: string;
        regenerate?: boolean;
      };
      const ownerId = String(b?.ownerId ?? "").trim();
      const ign = String(b?.ign ?? "").trim();
      const world = b?.world === "Zenith" ? "Zenith" : "Windia";
      if (!ownerId || !ign) return new Response("Invalid challenge", { status: 400 });
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM verify_challenges WHERE expires_at < ?", now);
      const ignLower = ign.toLowerCase();
      if (!b.regenerate) {
        const prev = this.ctx.storage.sql
          .exec<{ ign: string; code: string; expires_at: number; attempts: number }>(
            "SELECT ign, code, expires_at, attempts FROM verify_challenges WHERE owner_id = ? AND ign_lower = ? AND world = ? LIMIT 1",
            ownerId,
            ignLower,
            world
          )
          .toArray()[0];
        if (prev && prev.expires_at > now && prev.attempts < MAX_VERIFY_ATTEMPTS) {
          return Response.json({
            ok: true,
            challenge: {
              ownerId,
              ign: prev.ign,
              world,
              code: prev.code,
              expiresAt: prev.expires_at,
              attempts: prev.attempts
            }
          });
        }
      }
      const code = generateVerifyCode();
      const expiresAt = now + VERIFY_CODE_TTL_MS;
      this.ctx.storage.sql.exec(
        `INSERT INTO verify_challenges (owner_id, ign_lower, world, ign, code, expires_at, attempts)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(owner_id, ign_lower, world) DO UPDATE SET
           ign = excluded.ign,
           code = excluded.code,
           expires_at = excluded.expires_at,
           attempts = 0`,
        ownerId,
        ignLower,
        world,
        ign,
        code,
        expiresAt
      );
      return Response.json({
        ok: true,
        challenge: { ownerId, ign, world, code, expiresAt, attempts: 0 }
      });
    }
    if (url.pathname === "/verify-challenge" && request.method === "GET") {
      const ownerId = (url.searchParams.get("ownerId") ?? "").trim();
      const ign = (url.searchParams.get("ign") ?? "").trim();
      const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
      if (!ownerId) return Response.json({ challenge: null });
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM verify_challenges WHERE expires_at < ?", now);
      const rows = ign
        ? this.ctx.storage.sql
            .exec<{ ign: string; world: string; code: string; expires_at: number; attempts: number }>(
              "SELECT ign, world, code, expires_at, attempts FROM verify_challenges WHERE owner_id = ? AND ign_lower = ? AND world = ? LIMIT 1",
              ownerId,
              ign.toLowerCase(),
              world
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<{ ign: string; world: string; code: string; expires_at: number; attempts: number }>(
              "SELECT ign, world, code, expires_at, attempts FROM verify_challenges WHERE owner_id = ? ORDER BY expires_at DESC LIMIT 1",
              ownerId
            )
            .toArray();
      const r = rows[0];
      return Response.json({
        challenge: r
          ? {
              ownerId,
              ign: r.ign,
              world: r.world === "Zenith" ? "Zenith" : "Windia",
              code: r.code,
              expiresAt: r.expires_at,
              attempts: r.attempts
            }
          : null
      });
    }
    if (url.pathname === "/verify-challenge/attempt" && request.method === "POST") {
      const b = (await request.json()) as { ownerId?: string; ign?: string; world?: string };
      const ownerId = String(b?.ownerId ?? "").trim();
      const ign = String(b?.ign ?? "").trim();
      const world = b?.world === "Zenith" ? "Zenith" : "Windia";
      if (!ownerId || !ign) return new Response("Invalid attempt", { status: 400 });
      const now = Date.now();
      const ignLower = ign.toLowerCase();
      const row = this.ctx.storage.sql
        .exec<{ ign: string; code: string; expires_at: number; attempts: number }>(
          "SELECT ign, code, expires_at, attempts FROM verify_challenges WHERE owner_id = ? AND ign_lower = ? AND world = ? LIMIT 1",
          ownerId,
          ignLower,
          world
        )
        .toArray()[0];
      if (!row || row.expires_at <= now) {
        return Response.json({ ok: false, reason: "expired" }, { status: 404 });
      }
      if (row.attempts >= MAX_VERIFY_ATTEMPTS) {
        return Response.json({ ok: false, reason: "too_many_attempts" }, { status: 429 });
      }
      const nextAttempts = row.attempts + 1;
      this.ctx.storage.sql.exec(
        "UPDATE verify_challenges SET attempts = ? WHERE owner_id = ? AND ign_lower = ? AND world = ?",
        nextAttempts,
        ownerId,
        ignLower,
        world
      );
      return Response.json({
        ok: true,
        challenge: {
          ownerId,
          ign: row.ign,
          world,
          code: row.code,
          expiresAt: row.expires_at,
          attempts: nextAttempts
        }
      });
    }
    if (url.pathname === "/verify-challenge" && request.method === "DELETE") {
      const ownerId = (url.searchParams.get("ownerId") ?? "").trim();
      const ign = (url.searchParams.get("ign") ?? "").trim();
      const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
      if (ownerId && ign) {
        this.ctx.storage.sql.exec(
          "DELETE FROM verify_challenges WHERE owner_id = ? AND ign_lower = ? AND world = ?",
          ownerId,
          ign.toLowerCase(),
          world
        );
      }
      return Response.json({ ok: true });
    }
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
    if (url.pathname === "/profile-by-ign" && request.method === "GET") {
      const ign = (url.searchParams.get("ign") ?? "").trim();
      const world = (url.searchParams.get("world") ?? "").trim();
      if (!ign || !world) return Response.json({ userId: null });
      const rows = this.ctx.storage.sql
        .exec<{ user_id: string }>(
          "SELECT user_id FROM user_profiles WHERE LOWER(ign) = LOWER(?) AND world = ? ORDER BY verified DESC, updated_at DESC LIMIT 1",
          ign,
          world
        )
        .toArray();
      return Response.json({ userId: rows[0]?.user_id ?? null });
    }
    if (url.pathname === "/profile" && request.method === "GET") {
      const userId = url.searchParams.get("userId") ?? "";
      if (!userId) return Response.json({ profile: null });
      const rows = this.ctx.storage.sql
        .exec<{
          user_id: string;
          ign: string;
          world: string;
          job: string | null;
          level: number | null;
          photo_url: string;
          verified: number | null;
          verified_at: number | null;
          updated_at: number;
        }>(
          "SELECT user_id, ign, world, job, level, photo_url, verified, verified_at, updated_at FROM user_profiles WHERE user_id = ? LIMIT 1",
          userId
        )
        .toArray();
      const r = rows[0];
      const profile: UserProfile | null =
        r && isAllowedClassicRankPhotoUrl(r.photo_url)
          ? {
              userId: r.user_id,
              ign: r.ign,
              world: r.world === "Zenith" ? "Zenith" : "Windia",
              job: r.job,
              level: r.level,
              photoUrl: r.photo_url,
              verified: r.verified === 1,
              verifiedAt: r.verified_at ?? null,
              updatedAt: r.updated_at
            }
          : null;
      return Response.json({ profile });
    }
    if (url.pathname === "/profile" && request.method === "PUT") {
      const body = (await request.json()) as UserProfile;
      if (!body?.userId || !body.ign || !isAllowedClassicRankPhotoUrl(body.photoUrl)) {
        return new Response("Invalid profile", { status: 400 });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO user_profiles (user_id, ign, world, job, level, photo_url, verified, verified_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           ign = excluded.ign,
           world = excluded.world,
           job = excluded.job,
           level = excluded.level,
           photo_url = excluded.photo_url,
           verified = excluded.verified,
           verified_at = excluded.verified_at,
           updated_at = excluded.updated_at`,
        body.userId,
        body.ign,
        body.world === "Zenith" ? "Zenith" : "Windia",
        body.job ?? null,
        body.level ?? null,
        body.photoUrl,
        body.verified ? 1 : 0,
        body.verifiedAt ?? null,
        body.updatedAt || Date.now()
      );
      return Response.json({ ok: true });
    }
    if (url.pathname === "/profile" && request.method === "DELETE") {
      const userId = url.searchParams.get("userId") ?? "";
      if (userId) {
        this.ctx.storage.sql.exec("DELETE FROM user_profiles WHERE user_id = ?", userId);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/launcher" && request.method === "GET") {
      const channelId = url.searchParams.get("channelId") ?? "";
      if (!channelId) return Response.json({ messageId: null });
      const rows = this.ctx.storage.sql
        .exec<{ launcher_message_id: string }>(
          "SELECT launcher_message_id FROM channel_meta WHERE channel_id = ? LIMIT 1",
          channelId
        )
        .toArray();
      return Response.json({ messageId: rows[0]?.launcher_message_id ?? null });
    }
    if (url.pathname === "/launcher" && request.method === "PUT") {
      const body = (await request.json()) as { channelId?: string; messageId?: string };
      if (!body?.channelId || !body.messageId) {
        return new Response("Invalid launcher meta", { status: 400 });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO channel_meta (channel_id, launcher_message_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET
           launcher_message_id = excluded.launcher_message_id,
           updated_at = excluded.updated_at`,
        body.channelId,
        body.messageId,
        Date.now()
      );
      return Response.json({ ok: true });
    }
    if (url.pathname === "/template" && request.method === "GET") {
      const mapSlug = url.searchParams.get("mapSlug") ?? "";
      if (!mapSlug || mapSlug === "custom") return Response.json({ spots: null });
      const rows = this.ctx.storage.sql
        .exec<{ spots_json: string }>(
          "SELECT spots_json FROM map_templates WHERE map_slug = ? LIMIT 1",
          mapSlug
        )
        .toArray();
      if (!rows[0]) return Response.json({ spots: null });
      try {
        const parsed = JSON.parse(rows[0].spots_json) as PresetSpot[];
        return Response.json({ spots: Array.isArray(parsed) && parsed.length > 0 ? parsed : null });
      } catch {
        return Response.json({ spots: null });
      }
    }
    if (url.pathname === "/template" && request.method === "PUT") {
      const body = (await request.json()) as { mapSlug?: string; spots?: PresetSpot[] };
      if (
        !body?.mapSlug ||
        body.mapSlug === "custom" ||
        !/^[a-z0-9_-]{1,24}$/i.test(body.mapSlug) ||
        !Array.isArray(body.spots) ||
        body.spots.length === 0 ||
        body.spots.length > MAX_SPOTS
      ) {
        return new Response("Invalid map template", { status: 400 });
      }
      const cleanSpots: PresetSpot[] = body.spots.map((s) => ({
        label: String(s.label ?? "").slice(0, 24),
        x: Math.max(0.05, Math.min(0.95, Number(s.x))),
        y: Math.max(0.05, Math.min(0.95, Number(s.y)))
      }));
      if (cleanSpots.some((s) => !s.label || !Number.isFinite(s.x) || !Number.isFinite(s.y))) {
        return new Response("Invalid spot coordinates", { status: 400 });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO map_templates (map_slug, spots_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(map_slug) DO UPDATE SET
           spots_json = excluded.spots_json,
           updated_at = excluded.updated_at`,
        body.mapSlug,
        JSON.stringify(cleanSpots),
        Date.now()
      );
      return Response.json({ ok: true });
    }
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
    // The row is purged an hour after it expires, which leaves room for several retries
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
    const file =
      cmd.canAttachFiles === false ? undefined : await this.tryRenderBoardImage(activeView);
    const payload = buildBoardPayload(activeView, {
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
          const textPayload = buildBoardPayload(activeView);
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
    const file =
      cmd.canAttachFiles === false ? undefined : await this.tryRenderBoardImage(previewState);
    const payload = buildBoardPayload(previewState, {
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
          const textPayload = buildBoardPayload(previewState);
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
        outcome = joinQueue(current, cmd.actor, now, cmd.preferredSpots, cmd.trainMinutes);
        break;
      case "set_eta": {
        const actor = cmd.actor ?? cmd.actorId;
        const isMod = cmd.isMod ?? false;
        let spotIndex = cmd.spotIndex ?? -1;
        if (cmd.targetUserId) {
          if (!canManageRoom(current, actor, isMod)) {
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
        outcome = setSpotEta(current, spotIndex, cmd.minutes, actor, isMod, now, expected);
        break;
      }
      case "set_pref":
        outcome = updateQueuePreference(
          current,
          cmd.actorId,
          cmd.preferredSpots,
          now,
          cmd.trainMinutes
        );
        break;
      case "reorder_queue":
        outcome = reorderQueue(
          current,
          cmd.targetUserId,
          cmd.anchorUserId,
          cmd.position,
          cmd.actor ?? cmd.actorId,
          cmd.isMod,
          now
        );
        break;
      case "leave":
        outcome = leaveRoom(current, cmd.actor ?? cmd.actorId, now, cmd.scope);
        break;
      case "fill":
        outcome = offerSpot(
          current,
          cmd.spotIndex,
          cmd.actor,
          cmd.isMod,
          now,
          cmd.targetUserId,
          Boolean(cmd.allowOccupied)
        );
        break;
      case "claim":
        outcome = claimSpot(current, cmd.spotIndex, cmd.actor, cmd.isMod, now);
        break;
      case "seat_move":
        outcome = seatOrMoveUser(
          current,
          cmd.targetUserId,
          cmd.spotIndex,
          cmd.actor ?? cmd.actorId,
          cmd.isMod,
          now
        );
        break;
      case "add_guest":
        outcome = addGuestPlayer(
          current,
          cmd.guest,
          cmd.spotIndex,
          cmd.actor ?? cmd.actorId,
          cmd.isMod,
          now,
          cmd.preferredSpots
        );
        break;
      case "remove":
        outcome = removeUser(current, cmd.targetUserId, cmd.actor ?? cmd.actorId, cmd.isMod, now, cmd.scope);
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
          cmd.isMod,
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
        outcome = editChannel(current, cmd.newCh, cmd.actor ?? cmd.actorId, cmd.isMod, now);
        break;
      case "edit_spots":
        outcome = editSpots(current, cmd.spots, cmd.actor ?? cmd.actorId, cmd.isMod, now);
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
      return res;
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
    await this.triggerSync();
  }
}
