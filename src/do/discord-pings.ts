import { sanitizeLabel } from "../discord-security.ts";
import { offerExpired } from "../state/shared.ts";
import { DiscordApiError, type DiscordClient } from "../discord-api.ts";
import {
  EXPIRY_PING_MAX_AGE_MS,
  PING_TTL_MS,
  type RoomState,
  type UserRef,
  type World
} from "../types.ts";

export type PendingPingRow = {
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

export type PendingLeaderPingRow = {
  id: string;
  channel_id: string;
  room_id: string;
  requested_at: number;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
};

export type PendingExpiryPingRow = {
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

export type PendingCoverPingRow = {
  id: string;
  channel_id: string;
  room_id: string;
  spot_index: number;
  requester_name: string;
  is_open: number;
  leaving_at: number | null;
  expires_at: number;
  next_retry_at: number;
  attempts: number;
};

export const MAX_SYNC_ATTEMPTS = 5;
export const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000, 300000];
export const DISCORD_THREAD_ARCHIVED_CODE = 50083;

export interface DiscordPingHost {
  readonly storage: DurableObjectStorage;
  readonly discord: DiscordClient;
  loadState(): RoomState | null;
  getBlockedUntil(): number;
  setBlockedUntil(until: number): void;
  setLastBoardActivityAt(at: number): void;
  resolveDiscordMentionId(
    guildId: string,
    world: World,
    user: UserRef | null | undefined
  ): Promise<string | null>;
}

/** Runs a channel write, unarchiving the thread and retrying once if Discord says it is archived. */
export async function withUnarchive<T>(
  discord: DiscordClient,
  channelId: string,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (
      err instanceof DiscordApiError &&
      err.status === 400 &&
      err.discordCode === DISCORD_THREAD_ARCHIVED_CODE &&
      (await discord.unarchiveThread(channelId))
    ) {
      return await write();
    }
    throw err;
  }
}

/**
 * Drains due promotion / soft-claim offer pings so sticky board reposts land directly below the ping.
 * Returns true if a 429 rate limit was hit and the caller should stop draining.
 */
export async function drainPromotionPings(
  host: DiscordPingHost,
  now: number,
  stickyRepostRooms: Set<string>
): Promise<boolean> {
  const { sql } = host.storage;
  const duePings = sql
    .exec<PendingPingRow>(
      "SELECT id, channel_id, room_id, spot_index, user_id, seated_at, spot_label, map_name, ch, expires_at, next_retry_at, attempts FROM pending_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      now
    )
    .toArray();

  for (const ping of duePings) {
    if (Date.now() < host.getBlockedUntil()) {
      return true;
    }
    const latest = host.loadState();
    const spot = latest?.spots[ping.spot_index];
    const matchesSeated =
      spot?.occupant?.id === ping.user_id && spot?.seatedAt === ping.seated_at;
    const matchesOffer =
      spot?.pendingOffer?.user.id === ping.user_id &&
      spot?.pendingOffer?.offeredAt === ping.seated_at &&
      !offerExpired(spot.pendingOffer, Date.now());
    const stillValid =
      Date.now() < ping.expires_at &&
      latest !== null &&
      latest.roomId === ping.room_id &&
      latest.status === "active" &&
      (matchesSeated || matchesOffer);

    if (!stillValid) {
      sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
      continue;
    }

    try {
      const targetUser = matchesOffer ? spot!.pendingOffer!.user : spot!.occupant;
      const mentionId = await host.resolveDiscordMentionId(latest.guildId, latest.world, targetUser);
      const offerExpiresAt = matchesOffer ? spot!.pendingOffer!.expiresAt : null;
      const spotOccupied = matchesOffer && Boolean(spot!.occupant);
      if (matchesOffer && offerExpiresAt === null) {
        const player = mentionId ? `<@${mentionId}>` : `**${sanitizeLabel(targetUser?.ign || targetUser?.name || "Player", 32)}**`;
        const content = `Offered **${ping.spot_label}** to ${player} at **${latest.mapName} (Ch. ${latest.ch})**. No expiry. The Party Leader can click **✓ Claim Spot** when ready.`;
        await host.discord.sendNotice(ping.channel_id, content, mentionId ? [mentionId] : [], ping.id);
      } else if (mentionId) {
        await host.discord.sendPromotionPing(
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
        const displayName =
          sanitizeLabel(targetUser?.ign || targetUser?.name || "Player", 32) || "Player";
        const headline = spotOccupied ? "you're up next for" : "your spot is up on";
        const content =
          offerExpiresAt !== null
            ? `**${displayName}** ${headline} **${ping.spot_label}** at **${latest.mapName} (Ch. ${latest.ch})**! Claim your spot on MapleLounge (expires <t:${Math.floor(offerExpiresAt / 1000)}:R>).`
            : `**${displayName}** your spot is up! You're on **${ping.spot_label}** at **${latest.mapName} (Ch. ${latest.ch})**.`;
        await host.discord.sendNotice(ping.channel_id, content, [], ping.id);
      }
      sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
      stickyRepostRooms.add(ping.room_id);
      // The ping now sits below the board, even if this loop ends before reposting it
      host.setLastBoardActivityAt(0);
    } catch (err) {
      if (
        err instanceof DiscordApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 429
      ) {
        sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
        continue;
      }
      if (err instanceof DiscordApiError && err.status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
            "UPDATE pending_pings SET next_retry_at = MAX(next_retry_at, ?) WHERE id = ?",
            retryAt,
            ping.id
          );
        });
        return true;
      }
      const nextAttempts = ping.attempts + 1;
      if (nextAttempts >= MAX_SYNC_ATTEMPTS) {
        sql.exec("DELETE FROM pending_pings WHERE id = ?", ping.id);
        console.error("Exhausted retries sending promotion ping:", err);
        continue;
      }
      const delayMs = BACKOFF_MS[Math.min(ping.attempts, BACKOFF_MS.length - 1)] ?? 5000;
      sql.exec(
        "UPDATE pending_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
        Date.now() + delayMs,
        nextAttempts,
        ping.id
      );
    }
  }
  return false;
}

export async function flushLeaderClaimPings(
  host: DiscordPingHost,
  stickyRepostRooms: Set<string>
): Promise<void> {
  const { sql } = host.storage;
  const due = sql
    .exec<PendingLeaderPingRow>(
      "SELECT id, channel_id, room_id, requested_at, expires_at, next_retry_at, attempts FROM pending_leader_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      Date.now()
    )
    .toArray();
  const drop = (id: string) => sql.exec("DELETE FROM pending_leader_pings WHERE id = ?", id);

  for (const ping of due) {
    if (Date.now() < host.getBlockedUntil()) return;
    const send = async (): Promise<{ messageId: string; deleteAt: number } | null> => {
      const latest = host.loadState();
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
      const mentionId = await host.resolveDiscordMentionId(latest.guildId, latest.world, leaderRef);
      const leaderName = latest.leader?.ign || latest.leader?.name || latest.leaderName || "";
      const leaderText = mentionId
        ? `<@${mentionId}>`
        : `**${sanitizeLabel(leaderName, 32) || "Leader"}**`;
      const requesterName =
        sanitizeLabel(claim.requester.ign || claim.requester.name, 32) || "Player";
      const content = `👑 ${leaderText} — **${requesterName}** requested Party Leadership on **${latest.mapName} (Ch. ${latest.ch})**! Transfers <t:${Math.floor(claim.expiresAt / 1000)}:R> unless you click **✋ Keep Leader**.`;
      const messageId = await host.discord.sendNotice(
        ping.channel_id,
        content,
        mentionId ? [mentionId] : [],
        ping.id
      );
      return { messageId, deleteAt: Math.max(Date.now() + 60_000, claim.expiresAt + 60_000) };
    };
    try {
      const sent = await withUnarchive(host.discord, ping.channel_id, send);
      if (sent === null) {
        drop(ping.id);
        continue;
      }
      host.storage.transactionSync(() => {
        drop(ping.id);
        sql.exec(
          "INSERT OR IGNORE INTO pending_deletes (message_id, channel_id, next_retry_at) VALUES (?, ?, ?)",
          sent.messageId,
          ping.channel_id,
          sent.deleteAt
        );
      });
      stickyRepostRooms.add(ping.room_id);
      host.setLastBoardActivityAt(0);
    } catch (err) {
      const status = err instanceof DiscordApiError ? err.status : 0;
      if (err instanceof DiscordApiError && status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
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
      sql.exec(
        "UPDATE pending_leader_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
        Date.now() + delayMs,
        ping.attempts + 1,
        ping.id
      );
    }
  }
}

export async function flushExpiryPings(
  host: DiscordPingHost,
  stickyRepostRooms: Set<string>
): Promise<void> {
  const { sql } = host.storage;
  const due = sql
    .exec<PendingExpiryPingRow>(
      "SELECT id, channel_id, room_id, spot_index, offered_name, offered_user_id, expires_at, next_retry_at, attempts FROM pending_expiry_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      Date.now()
    )
    .toArray();
  const drop = (id: string) => sql.exec("DELETE FROM pending_expiry_pings WHERE id = ?", id);

  for (const ping of due) {
    if (Date.now() < host.getBlockedUntil()) return;
    // Runs again for the retry after an unarchive, which can outlast the deadline or the Leader
    const send = async (): Promise<string | null> => {
      const latest = host.loadState();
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
      const leader = mentionId
        ? `<@${mentionId}>`
        : `**${sanitizeLabel(leaderName, 32) || "Leader"}**`;
      const player = /^\d{15,22}$/.test(ping.offered_user_id ?? "") && !latest.queue.some(q => q.user.id === ping.offered_user_id)
        ? ping.offered_user_id : null;
      const content = `⏰ ${leader} — **${ping.offered_name}** didn't claim **${spot.index + 1} · ${sanitizeLabel(spot.label, 24)}** in time.${spot.occupant ? "" : " The spot is open again."}${player ? ` <@${player}> Offer expired · use **+ Join Queue** to rejoin at the back.` : ""}`;
      return host.discord.sendNotice(ping.channel_id, content, [...new Set([mentionId, player].filter((id): id is string => !!id))], ping.id);
    };
    try {
      const messageId = await withUnarchive(host.discord, ping.channel_id, send);
      if (messageId === null) {
        drop(ping.id);
        continue;
      }
      host.storage.transactionSync(() => {
        drop(ping.id);
        sql.exec(
          "INSERT OR IGNORE INTO pending_deletes (message_id, channel_id, next_retry_at) VALUES (?, ?, ?)",
          messageId,
          ping.channel_id,
          Date.now() + PING_TTL_MS
        );
      });
      stickyRepostRooms.add(ping.room_id);
      host.setLastBoardActivityAt(0);
    } catch (err) {
      const status = err instanceof DiscordApiError ? err.status : 0;
      if (err instanceof DiscordApiError && status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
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
      sql.exec(
        "UPDATE pending_expiry_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
        Date.now() + delayMs,
        ping.attempts + 1,
        ping.id
      );
    }
  }
}

/** Sends queued `@here` cover requests inside the linked Discord thread. */
export async function flushCoverPings(
  host: DiscordPingHost,
  stickyRepostRooms: Set<string>
): Promise<void> {
  const { sql } = host.storage;
  const due = sql
    .exec<PendingCoverPingRow>(
      "SELECT id, channel_id, room_id, spot_index, requester_name, is_open, leaving_at, expires_at, next_retry_at, attempts FROM pending_cover_pings WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      Date.now()
    )
    .toArray();
  const drop = (id: string) => sql.exec("DELETE FROM pending_cover_pings WHERE id = ?", id);

  for (const ping of due) {
    if (Date.now() < host.getBlockedUntil()) return;
    const send = async (): Promise<boolean> => {
      const latest = host.loadState();
      const spot = latest?.spots[ping.spot_index];
      if (
        Date.now() >= ping.expires_at ||
        latest?.roomId !== ping.room_id ||
        latest.status !== "active" ||
        !spot ||
        spot.pendingOffer
      ) {
        return false;
      }
      const safeSpot = sanitizeLabel(spot.label, 24) || `Spot ${spot.index + 1}`;
      const safeMap = sanitizeLabel(latest.mapName, 56) || "Map";
      const safeRequester = sanitizeLabel(ping.requester_name, 32) || "Someone";
      const spotTitle = `**${spot.index + 1} · ${safeSpot}**`;
      const timing = !spot.occupant
        ? " (open now)"
        : spot.leavingAt != null && spot.leavingAt > Date.now()
          ? `, leaving at <t:${Math.floor(spot.leavingAt / 1000)}:t>`
          : "";
      const content = !spot.occupant
        ? `@here Need someone to cover ${spotTitle}${timing} at **${safeMap} (Ch. ${latest.ch})** (requested by ${safeRequester}).`
        : `@here Need someone to cover ${spotTitle} at **${safeMap} (Ch. ${latest.ch})**${timing} (requested by ${safeRequester}).`;
      await host.discord.sendCoverPing(ping.channel_id, content, ping.id);
      return true;
    };
    try {
      const sent = await withUnarchive(host.discord, ping.channel_id, send);
      drop(ping.id);
      if (sent) {
        stickyRepostRooms.add(ping.room_id);
        host.setLastBoardActivityAt(0);
      }
    } catch (err) {
      const status = err instanceof DiscordApiError ? err.status : 0;
      if (err instanceof DiscordApiError && status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
            "UPDATE pending_cover_pings SET next_retry_at = ? WHERE id = ?",
            retryAt,
            ping.id
          );
        });
        return;
      }
      if ((status >= 400 && status < 500) || ping.attempts + 1 >= MAX_SYNC_ATTEMPTS) {
        drop(ping.id);
        console.error("Dropping cover ping:", err);
        continue;
      }
      const delayMs = BACKOFF_MS[Math.min(ping.attempts, BACKOFF_MS.length - 1)] ?? 5000;
      sql.exec(
        "UPDATE pending_cover_pings SET next_retry_at = ?, attempts = ? WHERE id = ?",
        Date.now() + delayMs,
        ping.attempts + 1,
        ping.id
      );
    }
  }
}

/** Removes notices that have been up long enough. */
export async function flushDueDeletes(host: DiscordPingHost): Promise<void> {
  const { sql } = host.storage;
  const due = sql
    .exec<{ message_id: string; channel_id: string; attempts: number }>(
      "SELECT message_id, channel_id, attempts FROM pending_deletes WHERE next_retry_at <= ? ORDER BY next_retry_at ASC",
      Date.now()
    )
    .toArray();
  const drop = (messageId: string) =>
    sql.exec("DELETE FROM pending_deletes WHERE message_id = ?", messageId);

  for (const row of due) {
    if (Date.now() < host.getBlockedUntil()) return;
    try {
      await withUnarchive(host.discord, row.channel_id, () =>
        host.discord.deleteChannelMessageOrThrow(row.channel_id, row.message_id)
      );
      drop(row.message_id);
    } catch (err) {
      const status = err instanceof DiscordApiError ? err.status : 0;
      if (err instanceof DiscordApiError && status === 429) {
        const retryAt = Date.now() + (err.retryAfterMs ?? 2000);
        host.storage.transactionSync(() => {
          host.setBlockedUntil(retryAt);
          sql.exec(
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
      sql.exec(
        "UPDATE pending_deletes SET next_retry_at = ?, attempts = ? WHERE message_id = ?",
        Date.now() + delayMs,
        row.attempts + 1,
        row.message_id
      );
    }
  }
}
