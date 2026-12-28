import { describe, expect, it } from "vitest";
import {
  buildCustomId,
  hasBotAttachPermission,
  hasBotCreateThreadPermission,
  hasBotPostPermission,
  hasModPermission,
  parseCustomId,
  sanitizeLabel,
  validateAvatarHash,
  verifyDiscordSignature
} from "../src/discord-security.ts";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("discord-security", () => {
  it("verifies valid Ed25519 signatures and rejects tampered or stale requests", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)
    );

    const nowSec = 1766600000;
    const timestamp = String(nowSec);
    const body = new TextEncoder().encode(JSON.stringify({ type: 1 }));
    const payload = new Uint8Array(timestamp.length + body.length);
    payload.set(new TextEncoder().encode(timestamp), 0);
    payload.set(body, timestamp.length);

    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, payload));
    const sigHex = bytesToHex(sig);

    expect(await verifyDiscordSignature(body, sigHex, timestamp, pubHex, nowSec)).toBe(true);

    const badBody = new TextEncoder().encode(JSON.stringify({ type: 2 }));
    expect(await verifyDiscordSignature(badBody, sigHex, timestamp, pubHex, nowSec)).toBe(false);
    expect(await verifyDiscordSignature(body, sigHex, timestamp, pubHex, nowSec + 301)).toBe(false);
    expect(await verifyDiscordSignature(body, "zzzz", timestamp, pubHex, nowSec)).toBe(false);
    expect(await verifyDiscordSignature(body, null, timestamp, pubHex, nowSec)).toBe(false);
  });

  it("handles 64-bit Discord permission strings including thread send permissions", () => {
    expect(hasModPermission(String(1n << 3n))).toBe(true);
    expect(hasModPermission(String(1n << 4n))).toBe(true);
    expect(hasModPermission(String(1n << 13n))).toBe(true);
    expect(hasModPermission(String((1n << 55n) | (1n << 13n)))).toBe(true);
    expect(hasModPermission(String(1n << 55n))).toBe(false);
    expect(hasModPermission("not-a-number")).toBe(false);
    expect(hasModPermission(undefined)).toBe(false);

    // Regular text channel requires VIEW_CHANNEL + SEND_MESSAGES (Attach Files checked separately for text fallback)
    const textPerms = (1n << 10n) | (1n << 11n);
    expect(hasBotPostPermission(String(textPerms), 0)).toBe(true);
    expect(hasBotAttachPermission(String(textPerms))).toBe(false);
    expect(hasBotAttachPermission(String(textPerms | (1n << 15n)))).toBe(true);
    expect(hasBotPostPermission(String(textPerms), 11)).toBe(false); // Public thread lacks SEND_MESSAGES_IN_THREADS

    // Public/private thread requires VIEW_CHANNEL + SEND_MESSAGES_IN_THREADS
    const threadPerms = (1n << 10n) | (1n << 38n);
    expect(hasBotPostPermission(String(threadPerms), 11)).toBe(true);
    expect(hasBotPostPermission(String(threadPerms), 12)).toBe(true);
    expect(hasBotPostPermission(String(threadPerms), 0)).toBe(false);

    // Launcher thread creation requires VIEW_CHANNEL + CREATE_PUBLIC_THREADS + SEND_MESSAGES_IN_THREADS
    expect(hasBotCreateThreadPermission(String(threadPerms))).toBe(false);
    expect(hasBotCreateThreadPermission(String(threadPerms | (1n << 35n)))).toBe(true);
    expect(hasBotCreateThreadPermission(String(1n << 3n))).toBe(true); // Administrator
  });

  it("blocks masked links, obfuscated URLs, @@everyone bypasses, BiDi controls, emoji split, and loose custom_ids", () => {
    expect(sanitizeLabel("[Free Nitro](https://evil.gg/x)", 40)).toBe("Free Nitro");
    expect(sanitizeLabel("Click h*ttps://evil.example/x now", 40)).toBe("Click now");
    expect(sanitizeLabel("@@everyone `Top` <@12345> \u2066 *HS*", 32)).toBe("everyone Top HS");
    expect(sanitizeLabel("### > - Heading", 32)).toBe("Heading");
    // Code-point truncation never leaves a broken lone surrogate
    const trunc = sanitizeLabel("🍁🍁🍁🍁🍁", 3);
    expect(Array.from(trunc)).toHaveLength(3);
    expect(trunc).toBe("🍁🍁🍁");

    expect(validateAvatarHash("a_0123456789abcdef0123456789abcdef")).toBe(
      "a_0123456789abcdef0123456789abcdef"
    );
    expect(validateAvatarHash("../evil.png")).toBeNull();

    const cid = buildCustomId("1234567890", "fill", 2);
    expect(cid).toBe("mq:1234567890:fill:2");
    expect(parseCustomId(cid)).toEqual({ roomId: "1234567890", action: "fill", arg: "2" });

    // Launcher custom_ids
    expect(parseCustomId("mq:launcher:pick")).toEqual({ roomId: "launcher", action: "pick" });
    expect(parseCustomId("mq:launcher:custom")).toEqual({ roomId: "launcher", action: "custom" });
    expect(parseCustomId("mq:launcher:open_modal:rotting2")).toEqual({
      roomId: "launcher",
      action: "open_modal",
      arg: "rotting2"
    });
    expect(parseCustomId("mq:launcher:help")).toEqual({ roomId: "launcher", action: "help" });
    expect(parseCustomId("mq:r1:help")).toEqual({ roomId: "r1", action: "help" });
    expect(parseCustomId("mq:r1:help:x")).toBeNull();
    expect(parseCustomId("mq:launcher:open_modal:")).toBeNull();
    expect(parseCustomId("mq:launcher:pick:extra")).toBeNull();

    // Strict action/arg checks: empty fill arg or extra args rejected
    expect(parseCustomId("mq:1234567890:fill:")).toBeNull();
    expect(parseCustomId("mq:1234567890:fill")).toBeNull();
    expect(parseCustomId("mq:1234567890:fill:abc")).toBeNull();
    expect(parseCustomId("mq:1234567890:join:extra")).toBeNull();
    expect(parseCustomId("mq:1234567890:unknown")).toBeNull();

    for (const action of ["cancel_leader_claim", "pass_ign_modal"]) {
      expect(parseCustomId(`mq:r1:${action}`)).toEqual({ roomId: "r1", action });
      expect(parseCustomId(`mq:r1:${action}:x`)).toBeNull();
    }

    const alias = "p_0123456789abcdef";
    for (const action of ["mp_seat", "mp_hand", "mp_queue", "mp_off", "mp_lead", "mp_remove"]) {
      const id = buildCustomId("1".repeat(20), action, alias);
      expect(id.length).toBeLessThanOrEqual(100);
      expect(parseCustomId(id)).toEqual({ roomId: "1".repeat(20), action, arg: alias });
      expect(parseCustomId(`mq:r1:${action}`)).toBeNull();
      expect(parseCustomId(`mq:r1:${action}:bad id`)).toBeNull();
    }
    for (const action of [
      "manage_players",
      "mp_pick",
      "mp_more",
      "mp_back",
      "step_down_leader",
      "leader_tools",
      "lt_back",
      "lt_players",
      "lt_eta",
      "lt_manage"
    ]) {
      expect(parseCustomId(`mq:r1:${action}`)).toEqual({ roomId: "r1", action });
      expect(parseCustomId(`mq:r1:${action}:extra`)).toBeNull();
    }
    expect(parseCustomId("mq:launcher:verify")).toEqual({ roomId: "launcher", action: "verify" });
    expect(parseCustomId("mq:launcher:verify:extra")).toBeNull();
    expect(parseCustomId("mq:r1:cover:2")).toEqual({ roomId: "r1", action: "cover", arg: "2" });
    expect(parseCustomId("mq:r1:cover")).toBeNull();
    expect(parseCustomId("mq:r1:cover:abc")).toBeNull();

    // Verification buttons carry a ClassicRank code and nothing else
    for (const action of ["check", "swap"]) {
      const id = buildCustomId("verify", action, "LOUNGE-ABC123");
      expect(parseCustomId(id)).toEqual({ roomId: "verify", action, arg: "LOUNGE-ABC123" });
    }
    expect(parseCustomId("mq:verify:check")).toBeNull();
    expect(parseCustomId("mq:verify:check:../x")).toBeNull();
    expect(parseCustomId("mq:verify:check:LOUNGE")).toBeNull();
    expect(parseCustomId("mq:verify:join")).toBeNull();
    for (const arg of ["w_raskinrobbi", "z_Ab"]) {
      expect(parseCustomId(`mq:verify:claim:${arg}`)).toEqual({ roomId: "verify", action: "claim", arg });
    }
    for (const arg of ["", "w_a", "x_raskinrobbi", "w_has space", "w_fourteenchars1", "w_ab:cd", "LOUNGE-ABC123"]) {
      expect(parseCustomId(`mq:verify:claim:${arg}`)).toBeNull();
    }
    expect(parseCustomId("mq:1234567890:check:LOUNGE-ABC123")).toBeNull();
  });
});

describe("leaving ETA custom_ids", () => {
  it("accepts only well-formed ETA ids", () => {
    for (const action of ["eta_menu", "eta_pick"]) {
      expect(parseCustomId(`mq:r1:${action}`)).toEqual({ roomId: "r1", action });
      expect(parseCustomId(`mq:r1:${action}:1`)).toBeNull();
    }
    for (const arg of ["7_120_p_0123456789abcdef", "0_0_guest_abcdefghijklm"]) {
      expect(parseCustomId(`mq:r1:eta_set:${arg}`)).toEqual({ roomId: "r1", action: "eta_set", arg });
    }
    expect(parseCustomId("mq:r1:mp_eta:p_abc")).toEqual({ roomId: "r1", action: "mp_eta", arg: "p_abc" });
    for (const id of ["eta_set", "eta_set:1", "eta_set:7_120", "eta_set:1_15_", "eta_set:a_15_p_a", "eta_set:1_-5_p_a", "eta_set:1_1000_p_a", "mp_eta"]) {
      expect(parseCustomId(`mq:r1:${id}`)).toBeNull();
    }
  });
});
