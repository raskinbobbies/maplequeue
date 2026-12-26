import type { World } from "./types.ts";

export const VERIFY_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_VERIFY_ATTEMPTS = 5;
export const MAX_VERIFY_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
export const VERIFIED_PASS_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year
export const HANDOFF_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes

const ALLOWED_DISCORD_ATTACHMENT_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net"
]);

const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite"
] as const;

export type VerifyImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface VerifiedIgnRecord {
  ign: string;
  world: World;
  /** Most recent owner; prefer isVerifiedOwner() for ownership checks. */
  ownerId: string;
  /** Every account or browser that has proven it controls this character. */
  ownerIds: string[];
  verifiedAt: number;
}

export function isVerifiedOwner(
  rec: VerifiedIgnRecord | null | undefined,
  ownerId: string
): boolean {
  if (!rec) return false;
  return Array.isArray(rec.ownerIds) ? rec.ownerIds.includes(ownerId) : rec.ownerId === ownerId;
}

export interface VerifyChallenge {
  ownerId: string;
  ign: string;
  world: World;
  code: string;
  expiresAt: number;
  attempts: number;
}

export interface VisionCheckResult {
  ok: boolean;
  reason: string;
  code?: string;
  detectedNameplate?: string;
  detectedSpeech?: string;
}

export interface VerifiedIgnTokenPayload {
  ign: string;
  world: World;
  ownerId: string;
  verifiedAt: number;
  exp: number;
}

/** Short-lived proof that Discord user `d` asked to carry their verified IGN to the web. */
export interface VerifyHandoffPayload {
  d: string;
  ign: string;
  w: World;
  exp: number;
}

export function generateVerifyCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let digits = "";
  for (const b of bytes) {
    digits += String(b % 10);
  }
  return `ML-${digits}`;
}

export function detectImageMime(bytes: Uint8Array): VerifyImageMime | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

export function parseBase64DataUrl(
  input: string
): { bytes: Uint8Array; mime: VerifyImageMime } | null {
  const trimmed = input.trim();
  const match = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  const rawB64 = match ? match[2]!.replace(/\s+/g, "") : trimmed.replace(/\s+/g, "");
  if (!rawB64 || rawB64.length > Math.ceil((MAX_VERIFY_IMAGE_BYTES * 4) / 3) + 16) {
    return null;
  }
  let bin: string;
  try {
    bin = atob(rawB64);
  } catch {
    return null;
  }
  if (bin.length < 12 || bin.length > MAX_VERIFY_IMAGE_BYTES) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  const mime = detectImageMime(bytes);
  if (!mime) return null;
  return { bytes, mime };
}

export function isAllowedDiscordAttachmentUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.protocol === "https:" && ALLOWED_DISCORD_ATTACHMENT_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export async function fetchDiscordAttachmentImage(
  urlStr: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: true; bytes: Uint8Array; mime: VerifyImageMime } | { ok: false; reason: string }> {
  if (!isAllowedDiscordAttachmentUrl(urlStr)) {
    return { ok: false, reason: "Invalid Discord attachment URL." };
  }
  let res: Response;
  try {
    res = await fetchImpl(urlStr, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    return { ok: false, reason: "Could not download the screenshot from Discord. Please try again." };
  }
  if (!res.ok) {
    return { ok: false, reason: "Could not download the screenshot from Discord." };
  }
  const lenHeader = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(lenHeader) && lenHeader > MAX_VERIFY_IMAGE_BYTES) {
    return { ok: false, reason: "Screenshot must be 4 MB or smaller." };
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_VERIFY_IMAGE_BYTES) {
    return { ok: false, reason: "Screenshot must be 4 MB or smaller." };
  }
  const mime = detectImageMime(buf);
  if (!mime) {
    return { ok: false, reason: "Please attach a PNG, JPEG, or WebP screenshot." };
  }
  return { ok: true, bytes: buf, mime };
}

function normalizeAlnum(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function evaluateVisionPayload(
  parsed: {
    isGameScreenshot?: unknown;
    detectedNameplate?: unknown;
    detectedSpeech?: unknown;
    sameCharacter?: unknown;
    reason?: unknown;
  },
  expectedIgn: string,
  expectedCode: string
): VisionCheckResult {
  const isGame = parsed.isGameScreenshot === true;
  const sameChar = parsed.sameCharacter !== false;
  const detectedNameplate =
    typeof parsed.detectedNameplate === "string" ? parsed.detectedNameplate.trim() : "";
  const detectedSpeech =
    typeof parsed.detectedSpeech === "string" ? parsed.detectedSpeech.trim() : "";
  const modelReason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";

  if (!isGame) {
    return {
      ok: false,
      detectedNameplate,
      detectedSpeech,
      reason:
        modelReason ||
        "That doesn't look like an in-game MapleStory Classic screenshot. Stand in-game, say the code in All Chat, and screenshot your character."
    };
  }

  const codeNorm = normalizeAlnum(expectedCode);
  const digitsOnly = expectedCode.replace(/\D/g, "");
  const speechNorm = normalizeAlnum(detectedSpeech);
  const codeMatched =
    speechNorm.includes(codeNorm) ||
    (digitsOnly.length === 4 && speechNorm.includes(`ML${digitsOnly}`));

  if (!codeMatched) {
    return {
      ok: false,
      detectedNameplate,
      detectedSpeech,
      reason: detectedSpeech
        ? `Could not find code **${expectedCode}** in the speech bubble (read "${detectedSpeech.slice(0, 40)}"). Type **${expectedCode}** in All Chat and try again.`
        : `Could not read a speech bubble containing **${expectedCode}**. Type **${expectedCode}** in All Chat so the white bubble appears above your character.`
    };
  }

  const nameMatched =
    normalizeAlnum(detectedNameplate) === normalizeAlnum(expectedIgn) &&
    detectedNameplate.toLowerCase() === expectedIgn.toLowerCase();

  if (!nameMatched) {
    return {
      ok: false,
      detectedNameplate,
      detectedSpeech,
      reason: detectedNameplate
        ? `Saw speech bubble **${expectedCode}**, but the nameplate read **${detectedNameplate}** instead of **${expectedIgn}**.`
        : `Saw speech bubble **${expectedCode}**, but your character's nameplate wasn't clearly readable. Stand on a clear spot so your name tag isn't covered and try again.`
    };
  }

  if (!sameChar) {
    return {
      ok: false,
      detectedNameplate,
      detectedSpeech,
      reason:
        "The speech bubble and nameplate must belong to the same standing character. Move to a quiet spot and try again."
    };
  }

  return {
    ok: true,
    detectedNameplate,
    detectedSpeech,
    reason: "Verified!"
  };
}

export async function verifyScreenshotWithGemini(
  imageBytes: Uint8Array,
  mime: VerifyImageMime,
  expectedIgn: string,
  expectedCode: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<VisionCheckResult> {
  if (!apiKey || !apiKey.trim()) {
    return {
      ok: false,
      reason:
        "Automated IGN verification isn't enabled on this server yet (admin needs to set GEMINI_API_KEY)."
    };
  }

  const prompt = [
    "You verify MapleStory Classic in-game character ownership screenshots.",
    `Target IGN: "${expectedIgn}". Target verification code: "${expectedCode}".`,
    "Inspect the image carefully and return ONLY a JSON object with these exact keys:",
    '- "isGameScreenshot": boolean — true ONLY if this is an authentic 2D MapleStory Classic game screenshot showing a character sprite, in-game speech bubble, and dark character nameplate tag (false for Discord chat, plain text editors, browser text, or obviously pasted/edited text).',
    '- "sameCharacter": boolean — true if the white overhead speech bubble containing the code belongs to the exact character whose nameplate is directly underneath them.',
    '- "detectedNameplate": string — exact text read from the nameplate tag directly below the speaking character (empty string if unreadable).',
    '- "detectedSpeech": string — exact text read inside that character\'s overhead white speech bubble (empty string if none).',
    '- "reason": string — short 1-sentence note if anything is missing, covered, or mismatched.'
  ].join("\n");

  const encodedImage = uint8ToBase64(imageBytes);
  const responseSchema = {
    type: "OBJECT",
    required: ["isGameScreenshot", "sameCharacter", "detectedNameplate", "detectedSpeech", "reason"],
    properties: {
      isGameScreenshot: { type: "BOOLEAN" },
      sameCharacter: { type: "BOOLEAN" },
      detectedNameplate: { type: "STRING" },
      detectedSpeech: { type: "STRING" },
      reason: { type: "STRING" }
    }
  };

  let lastStatus = 0;
  for (const model of GEMINI_MODELS) {
    const generationConfig: Record<string, unknown> = {
      temperature: 0,
      maxOutputTokens: 1024,
      responseMimeType: "application/json",
      responseSchema
    };
    if (model.startsWith("gemini-3.")) {
      generationConfig.thinkingConfig = { thinkingLevel: "minimal" };
    }
    const body = JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: mime,
                data: encodedImage
              }
            }
          ]
        }
      ],
      generationConfig
    });

    let res: Response;
    try {
      res = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey.trim()
          },
          body,
          signal: AbortSignal.timeout(20000)
        }
      );
    } catch {
      lastStatus = 504;
      continue;
    }

    lastStatus = res.status;
    if (!res.ok) {
      const errJson = (await res.json().catch(() => null)) as {
        error?: { message?: string; status?: string; details?: Array<{ reason?: string }> };
      } | null;
      const errMsg = String(errJson?.error?.message ?? "");
      const hasKeyReason = errJson?.error?.details?.some((d) => d?.reason === "API_KEY_INVALID");
      const isBadKey =
        res.status === 401 ||
        hasKeyReason ||
        /api[_\s-]?key[_\s-]?(?:not[_\s-]?valid|invalid|expired|missing)/i.test(errMsg);
      if (isBadKey) {
        return {
          ok: false,
          code: "INVALID_API_KEY",
          reason: "Your Gemini API key was rejected by Google. Check it in Settings."
        };
      }
      if (
        res.status === 429 ||
        res.status === 500 ||
        res.status === 503 ||
        res.status === 404 ||
        res.status === 403
      ) {
        continue;
      }
      return {
        ok: false,
        code: "GEMINI_ERROR",
        reason: "Verification service returned an error. Please try again in a moment."
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const rawText = parts
      .filter((p) => p && typeof p.text === "string" && !p.thought)
      .map((p) => p.text!)
      .join("");
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return {
        ok: false,
        reason: "Could not read the screenshot clearly. Try showing your character and speech bubble clearly."
      };
    }
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      return evaluateVisionPayload(parsed, expectedIgn, expectedCode);
    } catch {
      return {
        ok: false,
        reason: "Could not parse verification response. Please try again."
      };
    }
  }

  return {
    ok: false,
    code: lastStatus === 429 ? "GEMINI_RATE_LIMIT" : "GEMINI_UNAVAILABLE",
    reason:
      lastStatus === 429
        ? "Verification is briefly rate-limited. Please try again in 30 seconds."
        : "Verification service is temporarily unavailable. Please try again shortly."
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importVerifyKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`maplequeue-verified-ign-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signVerifiedIgnToken(
  payload: VerifiedIgnTokenPayload,
  secret: string
): Promise<string> {
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importVerifyKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64))
  );
  return `${payloadB64}.${bytesToBase64Url(sig)}`;
}

export async function verifyVerifiedIgnToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now()
): Promise<VerifiedIgnTokenPayload | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await importVerifyKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!valid) return null;
  const payloadBytes = base64UrlToBytes(payloadB64);
  if (!payloadBytes) return null;
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(payloadBytes)
    ) as Partial<VerifiedIgnTokenPayload>;
    if (
      !parsed ||
      typeof parsed.ign !== "string" ||
      (parsed.world !== "Windia" && parsed.world !== "Zenith") ||
      typeof parsed.ownerId !== "string" ||
      typeof parsed.verifiedAt !== "number" ||
      typeof parsed.exp !== "number" ||
      now > parsed.exp
    ) {
      return null;
    }
    return {
      ign: parsed.ign,
      world: parsed.world,
      ownerId: parsed.ownerId,
      verifiedAt: parsed.verifiedAt,
      exp: parsed.exp
    };
  } catch {
    return null;
  }
}

// The "mlh1." prefix and dedicated key keep handoff tokens from ever validating as any other token
const HANDOFF_PREFIX = "mlh1.";

async function importHandoffKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`maplequeue-verify-handoff-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signVerifyHandoffToken(
  payload: VerifyHandoffPayload,
  secret: string
): Promise<string> {
  const data = HANDOFF_PREFIX + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHandoffKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return `${data}.${bytesToBase64Url(sig)}`;
}

export async function verifyVerifyHandoffToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now()
): Promise<VerifyHandoffPayload | null> {
  if (!token || !secret || token.length > 512 || !token.startsWith(HANDOFF_PREFIX)) return null;
  const parts = token.slice(HANDOFF_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  const payloadBytes = base64UrlToBytes(payloadB64);
  const sig = base64UrlToBytes(sigB64);
  if (!payloadBytes || !sig || sig.length !== 32) return null;
  const key = await importHandoffKey(secret);
  const data = new TextEncoder().encode(HANDOFF_PREFIX + payloadB64);
  if (!(await crypto.subtle.verify("HMAC", key, sig, data))) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as Partial<VerifyHandoffPayload>;
    if (
      typeof parsed?.d !== "string" ||
      typeof parsed.ign !== "string" ||
      (parsed.w !== "Windia" && parsed.w !== "Zenith") ||
      typeof parsed.exp !== "number" ||
      now > parsed.exp
    ) {
      return null;
    }
    return { d: parsed.d, ign: parsed.ign, w: parsed.w, exp: parsed.exp };
  } catch {
    return null;
  }
}
