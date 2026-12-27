/** Shared base64url + HMAC-SHA256 JSON token helpers used across Web, Editor, and Verify tokens. */

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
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

export interface HmacTokenOptions {
  /** Key derivation domain prefix (HMAC key is `${domain}:${secret}`). */
  domain: string;
  /** Optional literal prefix prepended to the serialized token (e.g. `"mlh1."`). */
  tokenPrefix?: string;
  /** Optional prefix prepended to the base64url payload before signing/verifying. */
  signedPrefix?: string;
  /** Optional maximum total token length accepted during verification. */
  maxLength?: number;
}

async function importHmacKey(domain: string, secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${domain}:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signHmacJsonToken(
  payload: unknown,
  secret: string,
  opts: HmacTokenOptions
): Promise<string> {
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signedData = `${opts.signedPrefix ?? ""}${payloadB64}`;
  const key = await importHmacKey(opts.domain, secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedData))
  );
  return `${opts.tokenPrefix ?? ""}${payloadB64}.${bytesToBase64Url(sig)}`;
}

export async function verifyHmacJsonToken(
  token: string | null | undefined,
  secret: string,
  opts: HmacTokenOptions
): Promise<unknown | null> {
  if (typeof token !== "string" || !token || typeof secret !== "string" || !secret) return null;
  if (opts.maxLength != null && token.length > opts.maxLength) return null;
  const tokenPrefix = opts.tokenPrefix ?? "";
  if (tokenPrefix && !token.startsWith(tokenPrefix)) return null;
  const rest = tokenPrefix ? token.slice(tokenPrefix.length) : token;
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot !== rest.lastIndexOf(".")) return null;
  const payloadB64 = rest.slice(0, dot);
  const sigB64 = rest.slice(dot + 1);
  // Reject invalid signature lengths and authenticate before decoding arbitrary payload bytes
  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;
  try {
    const key = await importHmacKey(opts.domain, secret);
    const signedData = `${opts.signedPrefix ?? ""}${payloadB64}`;
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(signedData)
    );
    if (!valid) return null;
    const payloadBytes = base64UrlToBytes(payloadB64);
    if (!payloadBytes) return null;
    return JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
}
