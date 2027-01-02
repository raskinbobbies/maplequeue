import type { DiscordMessagePayload } from "./format.ts";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const USER_AGENT = "DiscordBot (https://github.com/maplequeue, 0.1.0)";
const FETCH_TIMEOUT_MS = 8000;
const INLINE_RETRY_MAX_MS = 1500;
const ORIGINAL_404_DELAYS_MS = [300, 800];

export class DiscordApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfterMs: number | null;
  readonly discordCode: number | null;

  constructor(
    status: number,
    body: string,
    retryAfterMs: number | null = null,
    discordCode: number | null = null
  ) {
    super(`Discord API ${status}: ${body.slice(0, 200)}`);
    this.name = "DiscordApiError";
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
    this.discordCode = discordCode;
  }
}

export interface FileUpload {
  filename: string;
  bytes: Uint8Array;
  contentType: string;
}

export interface DiscordMessageResult {
  id: string;
  attachmentId: string | null;
  attachmentFilename: string | null;
}

interface ApplicationEmoji { id: string; name: string }

export interface DiscordClient {
  listApplicationEmojis(appId: string): Promise<ApplicationEmoji[]>;
  createApplicationEmoji(appId: string, name: string, image: string): Promise<ApplicationEmoji>;
  createChannelMessage(
    channelId: string,
    payload: DiscordMessagePayload,
    file?: FileUpload
  ): Promise<DiscordMessageResult>;
  editChannelMessage(
    channelId: string,
    messageId: string,
    payload: DiscordMessagePayload,
    file?: FileUpload
  ): Promise<DiscordMessageResult>;
  checkMessageExists(
    channelId: string,
    messageId: string
  ): Promise<"exists" | "missing" | "forbidden" | "unknown">;
  getLatestChannelMessageId(channelId: string): Promise<string | null>;
  deleteChannelMessage(channelId: string, messageId: string): Promise<void>;
  /** Like `deleteChannelMessage`, but throws `DiscordApiError` so the caller can retry. */
  deleteChannelMessageOrThrow(channelId: string, messageId: string): Promise<void>;
  createPublicThread(
    channelId: string,
    name: string,
    autoArchiveDuration?: number
  ): Promise<{ id: string }>;
  addThreadMember(threadId: string, userId: string): Promise<void>;
  archiveThread(channelId: string): Promise<void>;
  unarchiveThread(channelId: string): Promise<boolean>;
  sendPromotionPing(
    channelId: string,
    userId: string,
    spotLabel: string,
    mapName: string,
    ch: number,
    nonce?: string,
    allowInlineRetry?: boolean,
    offerExpiresAt?: number | null,
    spotOccupied?: boolean
  ): Promise<void>;
  /** Posts a plain message that pings only `mentionUserIds`, and returns its message ID. */
  sendNotice(
    channelId: string,
    content: string,
    mentionUserIds: string[],
    nonce: string
  ): Promise<string>;
  sendCoverPing(channelId: string, content: string, nonce: string): Promise<string>;
  editInteractionOriginal(
    applicationId: string,
    interactionToken: string,
    content: string,
    components?: unknown[]
  ): Promise<void>;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function buildRequestBody(
  payload: unknown,
  file?: FileUpload
): { body: string | FormData; headers: Record<string, string> } {
  if (!file) {
    return {
      body: JSON.stringify(payload),
      headers: { "Content-Type": "application/json" }
    };
  }
  const form = new FormData();
  form.set("payload_json", JSON.stringify(payload));
  const copy = new Uint8Array(file.bytes.byteLength);
  copy.set(file.bytes);
  form.set("files[0]", new Blob([copy], { type: file.contentType }), file.filename);
  return { body: form, headers: {} };
}

function parseDiscordCode(bodyText: string): number | null {
  try {
    const parsed = JSON.parse(bodyText) as { code?: unknown };
    return typeof parsed.code === "number" ? parsed.code : null;
  } catch {
    return null;
  }
}

async function parseRetryAfterMs(res: Response): Promise<{ ms: number; bodyText: string }> {
  const bodyText = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(bodyText) as { retry_after?: number };
    if (
      typeof parsed.retry_after === "number" &&
      Number.isFinite(parsed.retry_after) &&
      parsed.retry_after > 0
    ) {
      return { ms: Math.ceil(parsed.retry_after * 1000), bodyText };
    }
  } catch {
    // Fall through to Retry-After header
  }
  const headerVal = res.headers.get("Retry-After");
  if (headerVal) {
    const sec = Number(headerVal);
    if (Number.isFinite(sec) && sec > 0) {
      return { ms: Math.ceil(sec * 1000), bodyText };
    }
  }
  return { ms: 2000, bodyText };
}

interface DiscordRawMessage {
  id: string;
  attachments?: Array<{ id: string; filename?: string }>;
  components?: unknown[];
}

function findGalleryAttachment(
  nodes: unknown[] | undefined
): { id: string; filename: string | null } | null {
  if (!Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const rec = node as Record<string, unknown>;
    if (rec.type === 12 && Array.isArray(rec.items)) {
      for (const item of rec.items) {
        if (!item || typeof item !== "object") continue;
        const media = (item as Record<string, unknown>).media as Record<string, unknown> | undefined;
        if (media && typeof media.attachment_id === "string" && media.attachment_id.length > 0) {
          let filename: string | null = null;
          if (typeof media.url === "string") {
            const cleanPath = media.url.split("?")[0] ?? "";
            const seg = cleanPath.split("/").pop();
            if (seg) filename = seg;
          }
          return { id: media.attachment_id, filename };
        }
      }
    }
    if (Array.isArray(rec.components)) {
      const nested = findGalleryAttachment(rec.components);
      if (nested) return nested;
    }
  }
  return null;
}

function extractAttachment(
  msg: DiscordRawMessage,
  fallbackFilename?: string
): { attachmentId: string | null; attachmentFilename: string | null } {
  // In Discord Components V2, files referenced by MediaGallery appear in components[*].items[*].media.attachment_id
  // while top-level msg.attachments is empty. Check components first, then fall back to msg.attachments[0].
  const fromGallery = findGalleryAttachment(msg.components);
  if (fromGallery) {
    return {
      attachmentId: fromGallery.id,
      attachmentFilename: fromGallery.filename ?? fallbackFilename ?? null
    };
  }
  const top = msg.attachments?.[0];
  if (top?.id) {
    return {
      attachmentId: top.id,
      attachmentFilename: top.filename ?? fallbackFilename ?? null
    };
  }
  return { attachmentId: null, attachmentFilename: null };
}

export function createDiscordClient(
  botToken: string,
  fetchImpl: typeof fetch = fetch
): DiscordClient {
  async function requestJson<T = DiscordRawMessage>(
    method: string,
    path: string,
    payload?: unknown,
    file?: FileUpload,
    auth = true,
    allowInlineRetry = true
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const built = payload !== undefined ? buildRequestBody(payload, file) : null;
      const headers: Record<string, string> = {
        "User-Agent": USER_AGENT,
        ...(built?.headers ?? {})
      };
      if (auth) headers.Authorization = `Bot ${botToken}`;

      const res = await fetchImpl(`${DISCORD_API_BASE}${path}`, {
        method,
        headers,
        body: built?.body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });

      if (res.status === 429) {
        const { ms, bodyText } = await parseRetryAfterMs(res);
        if (allowInlineRetry && attempt === 0 && ms <= INLINE_RETRY_MAX_MS) {
          await sleep(ms);
          continue;
        }
        throw new DiscordApiError(429, bodyText, ms, parseDiscordCode(bodyText));
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new DiscordApiError(res.status, text, null, parseDiscordCode(text));
      }

      return (await res.json()) as T;
    }
    throw new DiscordApiError(429, "Rate limited after retry", 2000);
  }

  return {
    async listApplicationEmojis(appId) {
      return (await requestJson<{ items: ApplicationEmoji[] }>("GET", `/applications/${appId}/emojis`)).items;
    },
    createApplicationEmoji(appId, name, image) {
      return requestJson<ApplicationEmoji>("POST", `/applications/${appId}/emojis`, { name, image });
    },
    async createChannelMessage(channelId, payload, file) {
      const msg = await requestJson("POST", `/channels/${channelId}/messages`, payload, file);
      const { attachmentId, attachmentFilename } = extractAttachment(msg, file?.filename);
      return { id: msg.id, attachmentId, attachmentFilename };
    },

    async editChannelMessage(channelId, messageId, payload, file) {
      const msg = await requestJson(
        "PATCH",
        `/channels/${channelId}/messages/${messageId}`,
        payload,
        file
      );
      const { attachmentId, attachmentFilename } = extractAttachment(msg, file?.filename);
      return { id: msg.id, attachmentId, attachmentFilename };
    },

    async checkMessageExists(channelId, messageId) {
      try {
        const res = await fetchImpl(
          `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bot ${botToken}`,
              "User-Agent": USER_AGENT
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          }
        );
        await res.body?.cancel().catch(() => {});
        if (res.status === 200) return "exists";
        if (res.status === 404) return "missing";
        if (res.status === 403) return "forbidden";
        return "unknown";
      } catch {
        return "unknown";
      }
    },

    async getLatestChannelMessageId(channelId) {
      try {
        const res = await fetchImpl(
          `${DISCORD_API_BASE}/channels/${channelId}/messages?limit=1`,
          {
            method: "GET",
            headers: {
              Authorization: `Bot ${botToken}`,
              "User-Agent": USER_AGENT
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          }
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const msgs = (await res.json()) as Array<{ id?: string }>;
        return typeof msgs?.[0]?.id === "string" ? msgs[0].id : null;
      } catch {
        return null;
      }
    },

    async deleteChannelMessage(channelId, messageId) {
      try {
        const res = await fetchImpl(
          `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
          {
            method: "DELETE",
            headers: {
              Authorization: `Bot ${botToken}`,
              "User-Agent": USER_AGENT
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          }
        );
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort cleanup
      }
    },

    async deleteChannelMessageOrThrow(channelId, messageId) {
      const res = await fetchImpl(`${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`, {
        method: "DELETE",
        headers: { Authorization: `Bot ${botToken}`, "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      if (res.status === 429) {
        const { ms, bodyText } = await parseRetryAfterMs(res);
        throw new DiscordApiError(429, bodyText, ms, parseDiscordCode(bodyText));
      }
      const text = await res.text().catch(() => "");
      throw new DiscordApiError(res.status, text, null, parseDiscordCode(text));
    },

    async createPublicThread(channelId, name, autoArchiveDuration = 1440) {
      const thread = await requestJson("POST", `/channels/${channelId}/threads`, {
        name: Array.from(name).slice(0, 100).join(""),
        type: 11, // PUBLIC_THREAD
        auto_archive_duration: autoArchiveDuration
      });
      return { id: thread.id };
    },

    async addThreadMember(threadId, userId) {
      try {
        const res = await fetchImpl(
          `${DISCORD_API_BASE}/channels/${threadId}/thread-members/${userId}`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bot ${botToken}`,
              "User-Agent": USER_AGENT
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          }
        );
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort convenience: creator can still click <#threadId> even if this fails
      }
    },

    async archiveThread(channelId) {
      try {
        const res = await fetchImpl(`${DISCORD_API_BASE}/channels/${channelId}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bot ${botToken}`,
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT
          },
          body: JSON.stringify({ archived: true }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort cleanup
      }
    },

    async unarchiveThread(channelId) {
      const res = await fetchImpl(`${DISCORD_API_BASE}/channels/${channelId}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${botToken}`,
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT
        },
        body: JSON.stringify({ archived: false }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return true;
      }
      if (res.status === 429) {
        const { ms, bodyText } = await parseRetryAfterMs(res);
        throw new DiscordApiError(429, bodyText, ms, parseDiscordCode(bodyText));
      }
      const text = await res.text().catch(() => "");
      throw new DiscordApiError(res.status, text, null, parseDiscordCode(text));
    },

    async sendPromotionPing(
      channelId,
      userId,
      spotLabel,
      mapName,
      ch,
      nonce,
      allowInlineRetry = false,
      offerExpiresAt = null,
      spotOccupied = false
    ) {
      const headline = spotOccupied ? "you're up next for" : "your spot is up on";
      const content =
        offerExpiresAt !== null
          ? `<@${userId}> ${headline} **${spotLabel}** at **${mapName} (Ch. ${ch})**! Click **✓ Claim Spot** below (expires <t:${Math.floor(offerExpiresAt / 1000)}:R>), or choose **Leave → Decline Offer** to pass.`
          : `<@${userId}> your spot is up! You're on **${spotLabel}** at **${mapName} (Ch. ${ch})**.`;
      await requestJson(
        "POST",
        `/channels/${channelId}/messages`,
        {
          content,
          allowed_mentions: { parse: [], users: [userId] },
          ...(nonce ? { nonce, enforce_nonce: true } : {})
        },
        undefined,
        true,
        allowInlineRetry
      );
    },

    async sendNotice(channelId, content, mentionUserIds, nonce) {
      const msg = await requestJson(
        "POST",
        `/channels/${channelId}/messages`,
        {
          content,
          allowed_mentions: { parse: [], ...(mentionUserIds.length ? { users: mentionUserIds } : {}) },
          nonce,
          enforce_nonce: true
        },
        undefined,
        true,
        false
      );
      return msg.id;
    },

    async sendCoverPing(channelId, content, nonce) {
      // Only `@here` is intended; strip any `@everyone` defensively before enabling parse:["everyone"]
      const safeContent = content.replace(/@everyone/gi, "everyone");
      const msg = await requestJson(
        "POST",
        `/channels/${channelId}/messages`,
        {
          content: safeContent,
          allowed_mentions: { parse: ["everyone"] },
          nonce,
          enforce_nonce: true
        },
        undefined,
        true,
        false
      );
      return msg.id;
    },

    async editInteractionOriginal(applicationId, interactionToken, content, components) {
      for (let attempt = 0; attempt <= ORIGINAL_404_DELAYS_MS.length; attempt++) {
        try {
          await requestJson(
            "PATCH",
            `/webhooks/${applicationId}/${interactionToken}/messages/@original`,
            {
              content,
              ...(components ? { components } : {}),
              allowed_mentions: { parse: [] }
            },
            undefined,
            false
          );
          return;
        } catch (err) {
          const delay = ORIGINAL_404_DELAYS_MS[attempt];
          if (err instanceof DiscordApiError && err.status === 404 && delay !== undefined) {
            await sleep(delay);
            continue;
          }
          throw err;
        }
      }
    }
  };
}
