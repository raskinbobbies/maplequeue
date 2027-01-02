import {
  DiscordApiError,
  type DiscordMessageResult,
  type FileUpload
} from "../discord-api.ts";
import { buildBoardPayload, type DiscordMessagePayload } from "../format.ts";
import type { MonsterIds } from "../platform-monsters.ts";
import { expireRoom } from "../state.ts";
import type { RoomState } from "../types.ts";
import {
  BACKOFF_MS,
  DISCORD_THREAD_ARCHIVED_CODE,
  drainPromotionPings,
  flushCoverPings,
  flushDueDeletes,
  flushExpiryPings,
  flushLeaderClaimPings,
  withUnarchive,
  type DiscordPingHost
} from "./discord-pings.ts";

export type PendingEditRow = {
  message_id: string;
  channel_id: string;
  room_id: string;
  revision: number;
  state_json: string | null;
  legacy_payload_json: string | null;
  next_retry_at: number;
  attempts: number;
};

export type MessageAttachmentRow = {
  message_id: string;
  attachment_id: string | null;
  attachment_filename: string | null;
  rendered_visual_revision: number;
  image_retry_after: number;
};

/** 403 means the channel lacks Attach Files, so retrying on every edit would only spam 403s. */
export const IMAGE_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
/** Any other rejected upload is likely transient and must not blank the map for long. */
const IMAGE_TRANSIENT_COOLDOWN_MS = 30 * 1000;
/** Within this long of posting the board or seeing it at the bottom, assume it is still there. */
const STICKY_CHECK_THROTTLE_MS = 12_000;

export function imageCooldownMs(err: unknown): number {
  return err instanceof DiscordApiError && err.status === 403
    ? IMAGE_RETRY_COOLDOWN_MS
    : IMAGE_TRANSIENT_COOLDOWN_MS;
}

export function isRecoverableImage4xx(err: unknown): boolean {
  return (
    err instanceof DiscordApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 404 &&
    err.status !== 429 &&
    err.discordCode !== DISCORD_THREAD_ARCHIVED_CODE
  );
}

export function logImageFallback(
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

export interface DiscordSyncHost extends DiscordPingHost {
  waitUntil(promise: Promise<unknown>): void;
  saveState(state: RoomState, broadcast?: boolean): void;
  normalizeState(raw: RoomState): RoomState;
  getMessageAttachment(messageId: string): MessageAttachmentRow | null;
  saveMessageAttachment(
    messageId: string,
    attachmentId: string | null,
    attachmentFilename: string | null,
    renderedVisualRevision: number,
    now: number,
    imageRetryAfter?: number
  ): void;
  getPendingEditRevision(messageId: string): number | null;
  enqueueBoardEdit(state: RoomState, now: number): void;
  tryRenderBoardImage(state: RoomState): Promise<FileUpload | undefined>;
  getMonsterIds(slug: string): Promise<MonsterIds | undefined>;
  postBoardWithAmbiguousRetry(
    channelId: string,
    payload: DiscordMessagePayload,
    file?: FileUpload
  ): Promise<DiscordMessageResult>;
  rescheduleAlarm(): Promise<void>;
  isSyncDirty(): boolean;
  setSyncDirty(dirty: boolean): void;
  isStickyBumpRequested(): boolean;
  setStickyBumpRequested(requested: boolean): void;
  isBumpImageRetryRequested(): boolean;
  setBumpImageRetryRequested(requested: boolean): void;
  getLastBoardActivityAt(): number;
}

async function editWithArchivedRecovery(
  host: DiscordSyncHost,
  entry: PendingEditRow,
  payload: DiscordMessagePayload,
  file?: FileUpload
): Promise<DiscordMessageResult> {
  return withUnarchive(host.discord, entry.channel_id, () =>
    host.discord.editChannelMessage(entry.channel_id, entry.message_id, payload, file)
  );
}

async function editWithImageFallback(
  host: DiscordSyncHost,
  entry: PendingEditRow,
  snapshot: RoomState,
  monsterIds: MonsterIds | undefined,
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
    const result = await editWithArchivedRecovery(host, entry, payload, file);
    return { result, uploadedFile: file };
  } catch (err) {
    if (!hasImagePayload || !isRecoverableImage4xx(err)) throw err;
    imageError = err;
  }

  // A rejected kept attachment (stale ID) says nothing about uploads, so try a fresh PNG first
  if (!file && snapshot.status === "active") {
    logImageFallback(imageError, "keep-attachment PATCH rejected; retrying with fresh PNG");
    const freshFile = await host.tryRenderBoardImage(snapshot);
    if (freshFile) {
      try {
        const fresh = buildBoardPayload(snapshot, { monsterIds, attachmentFilename: freshFile.filename });
        const result = await editWithArchivedRecovery(host, entry, fresh, freshFile);
        return { result, uploadedFile: freshFile };
      } catch (err) {
        if (!isRecoverableImage4xx(err)) throw err;
        imageError = err;
      }
    }
  }

  // Text-only + attachments: [] so queue state is never dropped
  logImageFallback(imageError);
  const textOnly = buildBoardPayload(snapshot, { monsterIds, clearAttachments: true });
  const result = await editWithArchivedRecovery(host, entry, textOnly);
  return { result, imageCooldown: imageCooldownMs(imageError) };
}

async function repostIfSticky(
  host: DiscordSyncHost,
  entry: PendingEditRow,
  snapshot: RoomState,
  monsterIds: MonsterIds | undefined,
  file: FileUpload | undefined,
  bumped: boolean,
  stickyRepostRooms: Set<string>,
  skippedOnce: Set<string>
): Promise<"reposted" | "rate_limited" | "fallback"> {
  const { sql } = host.storage;
  const postNonce = `${entry.room_id}-b${entry.revision}`;
  const postPayload: DiscordMessagePayload = {
    ...buildBoardPayload(snapshot, { monsterIds, attachmentFilename: file?.filename }),
    nonce: postNonce,
    enforce_nonce: true
  };
  try {
    let posted: DiscordMessageResult;
    let fellBackToTextOnly = false;
    let imageCooldown = 0;
    try {
      posted = await host.postBoardWithAmbiguousRetry(entry.channel_id, postPayload, file);
    } catch (err) {
      if (file && isRecoverableImage4xx(err)) {
        logImageFallback(err);
        const textOnly: DiscordMessagePayload = {
          ...buildBoardPayload(snapshot, { monsterIds }),
          nonce: postNonce,
          enforce_nonce: true
        };
        posted = await host.postBoardWithAmbiguousRetry(entry.channel_id, textOnly);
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

    host.storage.transactionSync(() => {
      sql.exec("DELETE FROM pending_edits WHERE message_id = ?", oldMessageId);
      host.saveMessageAttachment(
        posted.id,
        nextAttId,
        nextAttFilename,
        nextRenderedRev,
        finishedAt,
        nextImageRetryAfter
      );
      const current = host.loadState();
      if (current && current.roomId === entry.room_id && current.messageId === oldMessageId) {
        current.messageId = posted.id;
        current.lastAttachmentId = nextAttId;
        current.lastAttachmentFilename = nextAttFilename;
        current.lastRenderedVisualRevision = nextRenderedRev;
        host.saveState(current);
        if (current.revision > entry.revision) {
          host.enqueueBoardEdit(current, finishedAt);
          host.setSyncDirty(true);
        }
      }
    });

    host.setLastBoardActivityAt(finishedAt);
    host.setStickyBumpRequested(false);
    stickyRepostRooms.delete(entry.room_id);
    skippedOnce.delete(oldMessageId);
    if (posted.id !== oldMessageId) {
      host.waitUntil(host.discord.deleteChannelMessage(entry.channel_id, oldMessageId));
    }
    return "reposted";
  } catch (err) {
    if (err instanceof DiscordApiError && err.status === 429) {
      // The bump was only delayed, so it keeps its image retry
      if (bumped) host.setBumpImageRetryRequested(true);
      const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
      host.storage.transactionSync(() => {
        host.setBlockedUntil(retryAt);
        sql.exec(
          "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
          retryAt,
          entry.message_id
        );
      });
      return "rate_limited";
    }
    console.warn("Sticky repost failed; falling back to in-place PATCH:", err);
    return "fallback";
  }
}

async function drainBoardEdits(
  host: DiscordSyncHost,
  stickyRepostRooms: Set<string>,
  skippedOnce: Set<string>
): Promise<void> {
  const { sql } = host.storage;
  const dueEdits = sql
    .exec<PendingEditRow>(
      "SELECT message_id, channel_id, room_id, revision, state_json, legacy_payload_json, next_retry_at, attempts FROM pending_edits WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      Date.now()
    )
    .toArray();

  for (const entry of dueEdits) {
    if (Date.now() < host.getBlockedUntil()) {
      break;
    }

    // Backward-compatible drain for preserved PR 1 legacy pending_edits rows
    if (!entry.state_json && entry.legacy_payload_json) {
      const legacyPayload = JSON.parse(entry.legacy_payload_json) as DiscordMessagePayload;
      try {
        await editWithArchivedRecovery(host, entry, legacyPayload);
        sql.exec(
          "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
          entry.message_id,
          entry.revision
        );
      } catch (err) {
        if (err instanceof DiscordApiError && err.status === 404) {
          sql.exec("DELETE FROM pending_edits WHERE message_id = ?", entry.message_id);
          continue;
        }
        if (isRecoverableImage4xx(err)) {
          sql.exec(
            "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
            entry.message_id,
            entry.revision
          );
          continue;
        }
        if (err instanceof DiscordApiError && err.status === 429) {
          const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
          host.storage.transactionSync(() => {
            host.setBlockedUntil(retryAt);
            sql.exec(
              "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
              retryAt,
              entry.message_id
            );
          });
          break;
        }
        const nextAttempts = entry.attempts + 1;
        const delayMs = BACKOFF_MS[Math.min(entry.attempts, BACKOFF_MS.length - 1)] ?? 300000;
        sql.exec(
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
      sql.exec(
        "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
        entry.message_id,
        entry.revision
      );
      continue;
    }

    const { clockOnly, ...raw } = JSON.parse(entry.state_json) as RoomState & { clockOnly?: boolean };
    const snapshot = host.normalizeState(raw);
    const msgMeta = host.getMessageAttachment(entry.message_id);
    const lastRenderedRev =
      msgMeta?.rendered_visual_revision ?? snapshot.lastRenderedVisualRevision;
    const keepId = msgMeta ? msgMeta.attachment_id : snapshot.lastAttachmentId;
    const keepFilename = msgMeta ? msgMeta.attachment_filename : snapshot.lastAttachmentFilename;
    const imageRetryAfter = msgMeta?.image_retry_after ?? 0;
    const imageOnCooldown = Date.now() < imageRetryAfter;

    const liveBefore = host.loadState();
    const isCurrentActiveBoard =
      snapshot.status === "active" &&
      liveBefore !== null &&
      liveBefore.status === "active" &&
      liveBefore.roomId === entry.room_id &&
      liveBefore.messageId === entry.message_id;

    const forceRepost =
      isCurrentActiveBoard &&
      (host.isStickyBumpRequested() || stickyRepostRooms.has(entry.room_id));
    const recentlyActive = Date.now() - host.getLastBoardActivityAt() < STICKY_CHECK_THROTTLE_MS;
    // A timer edit should never bump the board past a conversation.
    const timerEdit = clockOnly && !forceRepost;
    const checkLatest = !timerEdit && isCurrentActiveBoard && !forceRepost && !recentlyActive;

    // Render when reposting fresh board, or when visual state advanced (or missing attachment)
    // Bump is an explicit ask for a fresh board, so it retries the image during the cooldown
    const bumped = isCurrentActiveBoard && host.isBumpImageRetryRequested();
    const canRender = !timerEdit && snapshot.status === "active" && (!imageOnCooldown || bumped);
    const visualStale = snapshot.visualRevision > lastRenderedRev || !keepId || !keepFilename;
    const renderNow = canRender && (forceRepost || visualStale);
    const [latestMsgId, earlyFile, monsterIds] = await Promise.all([
      checkLatest ? host.discord.getLatestChannelMessageId(entry.channel_id) : null,
      renderNow ? host.tryRenderBoardImage(snapshot) : undefined,
      host.getMonsterIds(snapshot.mapSlug)
    ]);
    const shouldStickyRepost =
      forceRepost || (latestMsgId !== null && latestMsgId !== entry.message_id);
    const needsRender = canRender && (shouldStickyRepost || visualStale);

    let file = earlyFile;
    if (needsRender) {
      // Only a board that just turned out to be scrolled up still needs its image
      if (!renderNow) file = await host.tryRenderBoardImage(snapshot);
      const currentPendingRev = host.getPendingEditRevision(entry.message_id);
      if (currentPendingRev === null) {
        continue;
      }
      if (currentPendingRev !== entry.revision && !skippedOnce.has(entry.message_id)) {
        skippedOnce.add(entry.message_id);
        host.setSyncDirty(true);
        continue;
      }
    }

    // Consumed only once this revision is really being sent, not on a superseded skip
    if (bumped) host.setBumpImageRetryRequested(false);

    if (shouldStickyRepost) {
      const outcome = await repostIfSticky(
        host,
        entry,
        snapshot,
        monsterIds,
        file,
        bumped,
        stickyRepostRooms,
        skippedOnce
      );
      if (outcome === "reposted") continue;
      if (outcome === "rate_limited") break;
    }

    const renderedAt = Date.now();
    let payload: DiscordMessagePayload;
    let clearedImage = false;
    let hasImagePayload = false;

    if (file) {
      payload = buildBoardPayload(snapshot, { monsterIds, attachmentFilename: file.filename }, renderedAt);
      hasImagePayload = true;
    } else if (
      // Also covers a failed render: an outdated map beats wiping the one on the card
      keepId &&
      keepFilename &&
      (snapshot.status === "active" || snapshot.visualRevision === lastRenderedRev)
    ) {
      payload = buildBoardPayload(snapshot, {
        monsterIds,
        keepAttachmentId: keepId,
        keepAttachmentFilename: keepFilename
      }, renderedAt);
      hasImagePayload = true;
    } else {
      payload = buildBoardPayload(snapshot, { monsterIds, clearAttachments: true }, renderedAt);
      clearedImage = true;
    }

    try {
      const {
        result: edited,
        uploadedFile,
        imageCooldown
      } = timerEdit
        // Never unarchive a thread or regenerate the map just to advance a clock.
        ? { result: await host.discord.editChannelMessage(entry.channel_id, entry.message_id, payload) }
        : await editWithImageFallback(host, entry, snapshot, monsterIds, payload, file, hasImagePayload);
      const finishedAt = Date.now();
      host.storage.transactionSync(() => {
        sql.exec(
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
          nextAttFilename = edited.attachmentFilename ?? uploadedFile?.filename ?? keepFilename;
          if (uploadedFile) {
            nextRenderedRev = Math.max(lastRenderedRev, snapshot.visualRevision);
            nextImageRetryAfter = 0;
          }
        }

        host.saveMessageAttachment(
          entry.message_id,
          nextAttId,
          nextAttFilename,
          nextRenderedRev,
          finishedAt,
          nextImageRetryAfter
        );

        const current = host.loadState();
        if (current && current.roomId === entry.room_id && current.messageId === entry.message_id) {
          // A start alarm may have fired while this PATCH was in flight.
          // Acknowledge only the clock actually rendered so the alarm can re-arm.
          if (current.revision === snapshot.revision && current.queue.some(q =>
              q.availableAt && q.availableAt > renderedAt && q.availableAt <= finishedAt)) {
            current.etaRefresh = { revision: current.revision, lastAt: renderedAt };
          }
          current.lastAttachmentId = nextAttId;
          current.lastAttachmentFilename = nextAttFilename;
          current.lastRenderedVisualRevision = nextRenderedRev;
          host.saveState(current, !timerEdit);
        }
      });
      // Only a check that saw the board at the bottom may restart the window: edits alone
      // must not keep a buried board from ever being checked
      if (isCurrentActiveBoard && checkLatest && latestMsgId === entry.message_id) {
        host.setLastBoardActivityAt(finishedAt);
      }
      skippedOnce.delete(entry.message_id);
    } catch (err) {
      if (!timerEdit && err instanceof DiscordApiError && err.status === 404) {
        // Deleted inside the throttle window: redo with the check, which can repost it
        if (isCurrentActiveBoard && !forceRepost && recentlyActive) {
          host.setLastBoardActivityAt(0);
          host.setSyncDirty(true);
          continue;
        }
        host.storage.transactionSync(() => {
          sql.exec("DELETE FROM pending_edits WHERE message_id = ?", entry.message_id);
          const current = host.loadState();
          if (current && current.roomId === entry.room_id && current.status === "active") {
            host.saveState(expireRoom(current, Date.now()));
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
        sql.exec(
          "DELETE FROM pending_edits WHERE message_id = ? AND revision = ?",
          entry.message_id,
          entry.revision
        );
        if (timerEdit) {
          const current = host.loadState();
          if (current?.messageId === entry.message_id && current.revision === entry.revision) {
            current.etaRefresh = { revision: current.revision, lastAt: null };
            host.saveState(current, false);
          }
        }
        console.error("Permanent 4xx syncing board message:", err);
        continue;
      }
      if (err instanceof DiscordApiError && err.status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
            "UPDATE pending_edits SET next_retry_at = MAX(next_retry_at, ?) WHERE message_id = ?",
            retryAt,
            entry.message_id
          );
        });
        break;
      }

      const nextAttempts = entry.attempts + 1;
      const delayMs = BACKOFF_MS[Math.min(entry.attempts, BACKOFF_MS.length - 1)] ?? 300000;
      sql.exec(
        "UPDATE pending_edits SET next_retry_at = ?, attempts = ? WHERE message_id = ? AND revision = ?",
        Date.now() + delayMs,
        nextAttempts,
        entry.message_id,
        entry.revision
      );
    }
  }
}

export async function runDiscordSyncLoop(host: DiscordSyncHost): Promise<void> {
  // Hoisted across drain iterations so each message skips a superseded render at most once before sending
  const skippedOnce = new Set<string>();
  const stickyRepostRooms = new Set<string>();
  do {
    while (host.isSyncDirty()) {
      host.setSyncDirty(false);
      const now = Date.now();
      if (now < host.getBlockedUntil()) {
        break;
      }

      // 1. Drain due promotion / soft-claim offer pings FIRST so sticky board repost lands directly below the ping
      const hitRateLimit = await drainPromotionPings(host, now, stickyRepostRooms);

      if (!hitRateLimit) {
        await flushLeaderClaimPings(host, stickyRepostRooms);
      }

      if (!hitRateLimit) {
        await flushExpiryPings(host, stickyRepostRooms);
      }

      if (!hitRateLimit && Date.now() >= host.getBlockedUntil()) {
        await flushCoverPings(host, stickyRepostRooms);
      }

      if (hitRateLimit || Date.now() < host.getBlockedUntil()) {
        break;
      }

      await flushDueDeletes(host);
      if (Date.now() < host.getBlockedUntil()) {
        break;
      }

      // 2. Drain due board edits (with sticky-at-bottom repost when pinged, bumped, or scrolled past)
      await drainBoardEdits(host, stickyRepostRooms, skippedOnce);
    }
    await host.rescheduleAlarm();
  } while (host.isSyncDirty() && Date.now() >= host.getBlockedUntil());
}
