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

export interface DiscordClient {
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
  unarchiveThread(channelId: string): Promise<boolean>;
  sendPromotionPing(
    channelId: string,
    userId: string,
    spotLabel: string,
    mapName: string,
    ch: number,
    nonce?: string,
    allowInlineRetry?: boolean
  ): Promise<void>;
  editInteractionOriginal(
    applicationId: string,
    interactionToken: string,
    content: string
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

export function createDiscordClient(
  botToken: string,
  fetchImpl: typeof fetch = fetch
): DiscordClient {
  async function requestJson(
    method: string,
    path: string,
    payload?: unknown,
    file?: FileUpload,
    auth = true,
    allowInlineRetry = true
  ): Promise<{ id: string; attachments?: Array<{ id: string; filename?: string }> }> {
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

      return (await res.json()) as {
        id: string;
        attachments?: Array<{ id: string; filename?: string }>;
      };
    }
    throw new DiscordApiError(429, "Rate limited after retry", 2000);
  }

  return {
    async createChannelMessage(channelId, payload, file) {
      const msg = await requestJson("POST", `/channels/${channelId}/messages`, payload, file);
      const att = msg.attachments?.[0];
      return {
        id: msg.id,
        attachmentId: att?.id ?? null,
        attachmentFilename: att?.filename ?? file?.filename ?? null
      };
    },

    async editChannelMessage(channelId, messageId, payload, file) {
      const msg = await requestJson(
        "PATCH",
        `/channels/${channelId}/messages/${messageId}`,
        payload,
        file
      );
      const att = msg.attachments?.[0];
      return {
        id: msg.id,
        attachmentId: att?.id ?? null,
        attachmentFilename: att?.filename ?? file?.filename ?? null
      };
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

    async sendPromotionPing(channelId, userId, spotLabel, mapName, ch, nonce, allowInlineRetry = false) {
      await requestJson(
        "POST",
        `/channels/${channelId}/messages`,
        {
          content: `<@${userId}> your spot is up! You're on **${spotLabel}** at **${mapName} (Ch. ${ch})**.`,
          allowed_mentions: { parse: [], users: [userId] },
          ...(nonce ? { nonce, enforce_nonce: true } : {})
        },
        undefined,
        true,
        allowInlineRetry
      );
    },

    async editInteractionOriginal(applicationId, interactionToken, content) {
      for (let attempt = 0; attempt <= ORIGINAL_404_DELAYS_MS.length; attempt++) {
        try {
          await requestJson(
            "PATCH",
            `/webhooks/${applicationId}/${interactionToken}/messages/@original`,
            {
              content,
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
