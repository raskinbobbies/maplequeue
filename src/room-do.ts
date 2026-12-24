import { DurableObject } from "cloudflare:workers";
import type { Env, PresetSpot, RoomState, UserRef, World } from "./types.ts";
import { OPENING_TIMEOUT_MS, PING_TTL_MS, SYNC_RECOVERY_ALARM_MS } from "./types.ts";
import {
  closeRoom,
  createRoom,
  editChannel,
  expireRoom,
  fillOrTakeSpot,
  joinQueue,
  leaveRoom,
  passLeader,
  removeUser,
  type StateOutcome
} from "./state.ts";
import { buildBoardPayload, type DiscordMessagePayload } from "./format.ts";
import { createDiscordClient, DiscordApiError, type DiscordClient } from "./discord-api.ts";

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
    }
  | {
      type: "join";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      actor: UserRef;
    }
  | {
      type: "leave";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      actorId: string;
    }
  | {
      type: "fill" | "take";
      interactionId: string;
      roomId: string;
      sourceMessageId?: string;
      spotIndex: number;
      actor: UserRef;
      isMod: boolean;
    }
  | {
      type: "remove";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      scope?: "seat" | "queue";
      actorId: string;
      isMod: boolean;
    }
  | {
      type: "pass_leader";
      interactionId: string;
      roomId: string;
      targetUserId: string;
      actorId: string;
      isMod: boolean;
    }
  | {
      type: "edit_ch";
      interactionId: string;
      roomId: string;
      newCh: number;
      actorId: string;
      isMod: boolean;
    }
  | {
      type: "close";
      interactionId: string;
      roomId?: string;
      actorId: string;
      isMod: boolean;
    };

export interface RoomCommandResponse {
  ok: boolean;
  reply: string;
}

type PendingEditRow = {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  payload_json: string;
  next_retry_at: number;
  attempts: number;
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

const SEEN_RETENTION_MS = 60 * 60 * 1000;
const MAX_SYNC_ATTEMPTS = 5;
const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000, 300000];
const DISCORD_THREAD_ARCHIVED_CODE = 50083;

export class MapRoomDO extends DurableObject<Env> {
  private syncInFlight = false;
  private syncDirty = false;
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
          payload_json TEXT NOT NULL,
          next_retry_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL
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
        CREATE TABLE IF NOT EXISTS sync_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          blocked_until INTEGER NOT NULL
        );
      `);
      // Re-arm recovery alarm on DO restart if any pending sync work survived eviction
      if (this.hasPendingWork()) {
        await this.rescheduleAlarm(Date.now() + 1000);
      }
    });
  }

  private loadState(): RoomState | null {
    const rows = this.ctx.storage.sql
      .exec<{ state_json: string }>("SELECT state_json FROM room WHERE id = 1")
      .toArray();
    const row = rows[0];
    return row ? (JSON.parse(row.state_json) as RoomState) : null;
  }

  private saveState(state: RoomState): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO room (id, state_json) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json`,
      JSON.stringify(state)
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
    const payload = buildBoardPayload(state, {
      keepAttachmentId: state.lastAttachmentId ?? undefined,
      keepAttachmentFilename: state.lastAttachmentFilename ?? undefined
    });
    const earliest = Math.max(now, this.getBlockedUntil());
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_edits (message_id, channel_id, room_id, revision, payload_json, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(message_id) DO UPDATE SET
         channel_id = excluded.channel_id,
         room_id = excluded.room_id,
         revision = excluded.revision,
         payload_json = excluded.payload_json,
         next_retry_at = MAX(pending_edits.next_retry_at, excluded.next_retry_at),
         attempts = CASE
           WHEN pending_edits.next_retry_at > excluded.next_retry_at THEN pending_edits.attempts
           ELSE 0
         END`,
      state.messageId,
      state.channelId,
      state.roomId,
      state.revision,
      JSON.stringify(payload),
      earliest
    );
  }

  private enqueuePromotionPing(
    id: string,
    state: RoomState,
    promoted: { user: UserRef; spotIndex: number; spotLabel: string },
    now: number
  ): void {
    const earliest = Math.max(now, this.getBlockedUntil());
    const seatedAt = state.spots[promoted.spotIndex]?.seatedAt ?? now;
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_pings
       (id, channel_id, room_id, spot_index, user_id, seated_at, spot_label, map_name, ch, expires_at, next_retry_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      id,
      state.channelId,
      state.roomId,
      promoted.spotIndex,
      promoted.user.id,
      seatedAt,
      promoted.spotLabel,
      state.mapName,
      state.ch,
      now + PING_TTL_MS,
      earliest
    );
  }

  private getDuePendingEdits(now: number): PendingEditRow[] {
    return this.ctx.storage.sql
      .exec<PendingEditRow>(
        "SELECT message_id, channel_id, room_id, revision, payload_json, next_retry_at, attempts FROM pending_edits WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
        now
      )
      .toArray();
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
    const candidates: number[] = [];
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
    }
    const nextRetry = this.getEarliestPendingRetry();
    if (nextRetry !== null) {
      // Treat minPendingAt as a floor so an in-flight recovery alarm doesn't fire immediately at now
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

  private async armRecoveryAndSync(now: number): Promise<void> {
    // Arm a near-term recovery alarm BEFORE starting external I/O so eviction/crash recovers quickly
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

  private async editWithArchivedRecovery(
    entry: PendingEditRow,
    payload: DiscordMessagePayload
  ): Promise<void> {
    try {
      await this.discord.editChannelMessage(entry.channel_id, entry.message_id, payload);
    } catch (err) {
      if (
        err instanceof DiscordApiError &&
        err.status === 400 &&
        err.discordCode === DISCORD_THREAD_ARCHIVED_CODE
      ) {
        const unarchived = await this.discord.unarchiveThread(entry.channel_id);
        if (unarchived) {
          await this.discord.editChannelMessage(entry.channel_id, entry.message_id, payload);
          return;
        }
      }
      throw err;
    }
  }

  private async runSyncLoop(): Promise<void> {
    try {
      do {
        while (this.syncDirty) {
          this.syncDirty = false;
          const now = Date.now();
          if (now < this.getBlockedUntil()) {
            break;
          }

          // 1. Drain due board edits
          const dueEdits = this.getDuePendingEdits(now);
          let hitRateLimit = false;
          for (const entry of dueEdits) {
            if (Date.now() < this.getBlockedUntil()) {
              hitRateLimit = true;
              break;
            }
            const payload = JSON.parse(entry.payload_json) as DiscordMessagePayload;
            try {
              await this.editWithArchivedRecovery(entry, payload);
              this.ctx.storage.sql.exec(
                "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
                entry.message_id,
                entry.revision
              );
            } catch (err) {
              if (err instanceof DiscordApiError && err.status === 404) {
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
              if (err instanceof DiscordApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
                // Permanent 4xx client/permission error: drop edit to avoid infinite retries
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
                // Persist DO-level cooldown; do NOT count 429 toward MAX_SYNC_ATTEMPTS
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

              // Keep transient 5xx/network edits durable with capped backoff (up to 5m)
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

          if (hitRateLimit || Date.now() < this.getBlockedUntil()) {
            break;
          }

          // 2. Drain due promotion pings (with live state revalidation)
          const duePings = this.getDuePendingPings(Date.now());
          for (const ping of duePings) {
            if (Date.now() < this.getBlockedUntil()) break;
            const latest = this.loadState();
            const spot = latest?.spots[ping.spot_index];
            const stillValid =
              Date.now() < ping.expires_at &&
              latest !== null &&
              latest.roomId === ping.room_id &&
              latest.status === "active" &&
              spot?.occupant?.id === ping.user_id &&
              spot?.seatedAt === ping.seated_at;

            if (!stillValid) {
              this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
              continue;
            }

            try {
              await this.discord.sendPromotionPing(
                ping.channel_id,
                ping.user_id,
                ping.spot_label,
                latest.mapName,
                latest.ch,
                ping.id,
                false
              );
              this.ctx.storage.sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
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
        }
        await this.rescheduleAlarm();
      } while (this.syncDirty && Date.now() >= this.getBlockedUntil());
    } finally {
      this.syncInFlight = false;
      this.syncPromise = null;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/state" && request.method === "GET") {
      const state = this.reconcileExpiry(Date.now());
      return Response.json({ state });
    }
    if (url.pathname === "/command" && request.method === "POST") {
      const cmd = (await request.json()) as RoomCommand;
      const result = await this.executeCommand(cmd);
      return Response.json(result);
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
    payload: DiscordMessagePayload
  ): Promise<{ id: string; attachmentId: string | null; attachmentFilename: string | null }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.discord.createChannelMessage(channelId, payload);
      } catch (err) {
        // Retry once with the SAME nonce on ambiguous network/timeout/5xx failures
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
        // Reload state after await in case room closed while checking message existence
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

    // Reserve the slot synchronously in SQLite before awaiting Discord POST
    const reservation = createRoom({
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
    });
    this.saveState(reservation);

    const activeView: RoomState = { ...reservation, status: "active" };
    const payload = buildBoardPayload(activeView);
    payload.nonce = cmd.interactionId;
    payload.enforce_nonce = true;

    let posted: { id: string; attachmentId: string | null; attachmentFilename: string | null };
    try {
      posted = await this.postBoardWithAmbiguousRetry(activeView.channelId, payload);
    } catch (err) {
      this.saveState(expireRoom(reservation, Date.now()));
      const msg =
        err instanceof DiscordApiError && err.status === 403
          ? "Missing permission to post in this channel (need View Channel, Send Messages / Send Messages in Threads, Read Message History, and Attach Files)."
          : "Failed to post the map board to Discord. Please try again.";
      return { ok: false, reply: msg };
    }

    activeView.messageId = posted.id;
    activeView.lastAttachmentId = posted.attachmentId;
    activeView.lastAttachmentFilename = posted.attachmentFilename;

    const res: RoomCommandResponse = {
      ok: true,
      reply: `Opened **${activeView.mapName}** (Ch. ${activeView.ch} · ${activeView.world}).`
    };
    this.ctx.storage.transactionSync(() => {
      this.saveState(activeView);
      this.recordSeen(cmd.interactionId, res, Date.now());
    });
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

    const current = this.reconcileExpiry(now);
    const sourceMessageId = "sourceMessageId" in cmd ? cmd.sourceMessageId : undefined;
    const invalid = this.validateRoomContext(current, cmd.roomId, sourceMessageId);
    if (invalid || !current) {
      // If a user clicks a stale button on a closed board, re-queue closed edit (even if messageId was orphaned)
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

    let outcome: StateOutcome;
    switch (cmd.type) {
      case "join":
        outcome = joinQueue(current, cmd.actor, now);
        break;
      case "leave":
        outcome = leaveRoom(current, cmd.actorId, now);
        break;
      case "fill":
        outcome = fillOrTakeSpot(current, cmd.spotIndex, cmd.actor, cmd.isMod, now, "fill");
        break;
      case "take":
        outcome = fillOrTakeSpot(current, cmd.spotIndex, cmd.actor, cmd.isMod, now, "take");
        break;
      case "remove":
        outcome = removeUser(current, cmd.targetUserId, cmd.actorId, cmd.isMod, now, cmd.scope);
        break;
      case "pass_leader":
        outcome = passLeader(current, cmd.targetUserId, cmd.actorId, cmd.isMod, now);
        break;
      case "edit_ch":
        outcome = editChannel(current, cmd.newCh, cmd.actorId, cmd.isMod, now);
        break;
      case "close":
        outcome = closeRoom(current, cmd.actorId, cmd.isMod, now);
        break;
    }

    if (!outcome.ok) {
      const res: RoomCommandResponse = { ok: false, reply: outcome.error };
      this.recordSeen(cmd.interactionId, res, now);
      return res;
    }

    const res: RoomCommandResponse = { ok: true, reply: outcome.reply };

    // Commit state, pending edit, durable promotion ping, and dedupe record atomically
    this.ctx.storage.transactionSync(() => {
      this.saveState(outcome.state);
      this.enqueueBoardEdit(outcome.state, now);
      if (outcome.promoted) {
        this.enqueuePromotionPing(cmd.interactionId, outcome.state, outcome.promoted, now);
      }
      this.recordSeen(cmd.interactionId, res, now);
    });

    // Arm recovery alarm BEFORE external I/O and drain edits/pings in background
    this.ctx.waitUntil(
      this.armRecoveryAndSync(now).catch((err) => {
        console.error("Post-commit sync failed:", err);
      })
    );

    return res;
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const current = this.loadState();
    if (current && current.status === "active" && now >= current.expiresAt) {
      const closed = expireRoom(current, now);
      this.ctx.storage.transactionSync(() => {
        this.saveState(closed);
        this.enqueueBoardEdit(closed, now);
      });
    }
    // Always drain due pending edits & pings (including closed-board retries) and reschedule
    await this.triggerSync();
  }
}
