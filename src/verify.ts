import type { World } from "./types.ts";
import { signHmacJsonToken, verifyHmacJsonToken } from "./tokens.ts";

export const VERIFIED_PASS_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year
export const HANDOFF_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes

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

const VERIFIED_IGN_TOKEN_OPTS = { domain: "maplequeue-verified-ign-v1" } as const;

export async function signVerifiedIgnToken(
  payload: VerifiedIgnTokenPayload,
  secret: string
): Promise<string> {
  return signHmacJsonToken(payload, secret, VERIFIED_IGN_TOKEN_OPTS);
}

export async function verifyVerifiedIgnToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now()
): Promise<VerifiedIgnTokenPayload | null> {
  const parsed = (await verifyHmacJsonToken(
    token,
    secret,
    VERIFIED_IGN_TOKEN_OPTS
  )) as Partial<VerifiedIgnTokenPayload> | null;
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
}

// The "mlh1." prefix and dedicated key keep handoff tokens from ever validating as any other token
const HANDOFF_TOKEN_OPTS = {
  domain: "maplequeue-verify-handoff-v1",
  tokenPrefix: "mlh1.",
  signedPrefix: "mlh1.",
  maxLength: 512
} as const;

export async function signVerifyHandoffToken(
  payload: VerifyHandoffPayload,
  secret: string
): Promise<string> {
  return signHmacJsonToken(payload, secret, HANDOFF_TOKEN_OPTS);
}

export async function verifyVerifyHandoffToken(
  token: string | null | undefined,
  secret: string,
  now = Date.now()
): Promise<VerifyHandoffPayload | null> {
  const parsed = (await verifyHmacJsonToken(
    token,
    secret,
    HANDOFF_TOKEN_OPTS
  )) as Partial<VerifyHandoffPayload> | null;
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
}
