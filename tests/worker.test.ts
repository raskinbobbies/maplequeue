import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { createDiscordClient, DiscordApiError } from "../src/discord-api.ts";
import { createRoom } from "../src/state.ts";
import { resolvePreset } from "../src/presets.ts";
import type { Env } from "../src/types.ts";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signedRequest(
  kp: CryptoKeyPair,
  bodyObj: unknown,
  path = "/interactions"
): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = new TextEncoder().encode(JSON.stringify(bodyObj));
  const payload = new Uint8Array(ts.length + raw.length);
  payload.set(new TextEncoder().encode(ts), 0);
  payload.set(raw, ts.length);
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", kp.privateKey, payload));
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": bytesToHex(sig),
      "X-Signature-Timestamp": ts
    },
    body: raw
  });
}

describe("worker routing, deferred open, error boundary, and Discord client", () => {
  it("routes all interaction types, defers /map open, checks thread perms, and catches DO errors", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)
    );

    const preset = resolvePreset("pd3")!;
    const room = createRoom({
      roomId: "room77",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 7,
      world: "Windia",
      spots: preset.spots,
      creator: { id: "u1", name: "BabyMilo", avatar: null },
      now: Date.now()
    });
    room.messageId = "msg-77";

    const sentCmds: Array<{ type: string; [k: string]: unknown }> = [];
    let failDO = false;
    const fakeStub = {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        if (failDO) return new Response("boom", { status: 500 });
        if (url.endsWith("/state")) return Response.json({ state: room });
        const body = JSON.parse(String(init?.body));
        sentCmds.push(body);
        return Response.json({ ok: true, reply: `handled:${body.type}` });
      })
    };

    const env = {
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_APPLICATION_ID: "app1",
      MAP_ROOMS: {
        idFromName: vi.fn(() => "do-id"),
        get: vi.fn(() => fakeStub)
      }
    } as unknown as Env;

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => bgTasks.push(p))
    } as unknown as ExecutionContext;

    const origFetch = globalThis.fetch;
    const webhookEdits: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/webhooks/app1/")) {
        webhookEdits.push(String(init?.body));
      }
      return Response.json({ id: "orig-1" });
    }) as unknown as typeof fetch;

    try {
      expect((await worker.fetch(new Request("https://worker.test/health"), env)).status).toBe(200);

      // Invalid signature -> 401
      const bad = await worker.fetch(
        new Request("https://worker.test/interactions", {
          method: "POST",
          headers: {
            "X-Signature-Ed25519": "00".repeat(64),
            "X-Signature-Timestamp": String(Math.floor(Date.now() / 1000))
          },
          body: JSON.stringify({ type: 1 })
        }),
        env
      );
      expect(bad.status).toBe(401);

      // Valid PING & Autocomplete
      expect(await (await worker.fetch(await signedRequest(kp, { type: 1 }), env)).json()).toEqual({
        type: 1
      });
      const ac = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i1",
            type: 4,
            token: "t",
            data: {
              name: "map",
              options: [
                {
                  name: "open",
                  type: 1,
                  options: [{ name: "map", type: 3, value: "pd3", focused: true }]
                }
              ]
            }
          }),
          env
        )
      ).json()) as { type: number; data: { choices: Array<{ value: string }> } };
      expect(ac.type).toBe(8);
      expect(ac.data.choices[0]?.value).toBe("pd3");

      // /map open in a thread with SEND_MESSAGES_IN_THREADS defers immediately (type 5, flags 64)
      const threadPerms = String((1n << 10n) | (1n << 38n) | (1n << 15n));
      const openRes = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-open",
            type: 2,
            token: "tok-open",
            guild_id: "g1",
            channel_id: "c1",
            channel: { id: "c1", type: 11 },
            app_permissions: threadPerms,
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: {
              name: "map",
              options: [
                {
                  name: "open",
                  type: 1,
                  options: [
                    { name: "map", type: 3, value: "pd3" },
                    { name: "ch", type: 4, value: 7 }
                  ]
                }
              ]
            }
          }),
          env,
          ctx
        )
      ).json()) as { type: number; data: { flags: number } };
      expect(openRes.type).toBe(5);
      expect(openRes.data.flags).toBe(64);
      await Promise.all(bgTasks.splice(0));
      expect(sentCmds[0]?.type).toBe("open");
      expect(webhookEdits[0]).toContain("handled:open");

      // Table-driven component & modal routes
      const componentCases: Array<{ custom_id: string; values?: string[]; expectedType?: string }> = [
        { custom_id: "mq:room77:join", expectedType: "join" },
        { custom_id: "mq:room77:leave", expectedType: "leave" },
        { custom_id: "mq:room77:fill:1", expectedType: "fill" },
        { custom_id: "mq:room77:take:1", expectedType: "take" },
        { custom_id: "mq:room77:rmseat", values: ["u2"], expectedType: "remove" },
        { custom_id: "mq:room77:rmq", values: ["u3"], expectedType: "remove" },
        { custom_id: "mq:room77:leadsel", values: ["u2"], expectedType: "pass_leader" },
        { custom_id: "mq:room77:close", expectedType: "close" }
      ];
      for (const tc of componentCases) {
        sentCmds.length = 0;
        const r = await worker.fetch(
          await signedRequest(kp, {
            id: `ic-${tc.custom_id}`,
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            message: { id: "msg-77" },
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: tc.custom_id, values: tc.values }
          }),
          env
        );
        expect(r.status).toBe(200);
        expect(sentCmds[0]?.type).toBe(tc.expectedType);
      }

      // Stale Maple Chat message rejected
      const staleMaple = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-stale-maple",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            message: { id: "old-msg" },
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:maple" }
          }),
          env
        )
      ).json()) as { data: { content: string } };
      expect(staleMaple.data.content).toContain("no longer active");

      // Edit Ch returns immediate Modal (type 9), and Modal Submit routes edit_ch
      const modal = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-editch",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:editch" }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(modal.type).toBe(9);

      sentCmds.length = 0;
      await worker.fetch(
        await signedRequest(kp, {
          id: "i-modal-sub",
          type: 5,
          token: "t",
          guild_id: "g1",
          channel_id: "c1",
          member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
          data: {
            custom_id: "mq:room77:editch_modal",
            components: [{ type: 1, components: [{ type: 4, custom_id: "ch", value: "12" }] }]
          }
        }),
        env
      );
      expect(sentCmds[0]).toMatchObject({ type: "edit_ch", newCh: 12 });

      // DO failure returns clean ephemeral reply instead of unhandled 500
      failDO = true;
      const errRes = await worker.fetch(
        await signedRequest(kp, {
          id: "i-err",
          type: 3,
          token: "t",
          guild_id: "g1",
          channel_id: "c1",
          member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
          data: { custom_id: "mq:room77:join" }
        }),
        env
      );
      expect(errRes.status).toBe(200);
      expect(((await errRes.json()) as { data: { content: string } }).data.content).toContain(
        "Something went wrong"
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("honors full Retry-After, sends DiscordBot User-Agent, and restricts promotion ping mentions", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let attempt = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/messages/m429-short") && attempt++ === 0) {
        return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
      }
      if (url.includes("/messages/m429-long")) {
        return new Response("", { status: 429, headers: { "Retry-After": "12" } });
      }
      if (url.includes("/messages/m404")) {
        return new Response("Unknown Message", { status: 404 });
      }
      return Response.json({ id: "msg1", attachments: [{ id: "att1", filename: "map-r2.png" }] });
    }) as unknown as typeof fetch;

    const client = createDiscordClient("bot-secret", mockFetch);

    const edited = await client.editChannelMessage(
      "c1",
      "m429-short",
      { flags: 32768, components: [], allowed_mentions: { parse: [] } },
      { filename: "map-r2.png", bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" }
    );
    expect(edited).toEqual({ id: "msg1", attachmentId: "att1", attachmentFilename: "map-r2.png" });
    expect((calls[0]?.init?.headers as Record<string, string>)["User-Agent"]).toMatch(/^DiscordBot /);

    // Long Retry-After fails fast with full 12_000ms delay instead of retrying early
    try {
      await client.editChannelMessage("c1", "m429-long", {
        flags: 32768,
        components: [],
        allowed_mentions: { parse: [] }
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DiscordApiError);
      expect((err as DiscordApiError).retryAfterMs).toBe(12000);
    }

    await expect(
      client.editChannelMessage("c1", "m404", {
        flags: 32768,
        components: [],
        allowed_mentions: { parse: [] }
      })
    ).rejects.toThrow(DiscordApiError);

    await client.sendPromotionPing("c1", "u55", "4 · Bot", "Perilous Descent III", 7, "nonce-1");
    const lastBody = JSON.parse(String(calls[calls.length - 1]?.init?.body));
    expect(lastBody.allowed_mentions).toEqual({ parse: [], users: ["u55"] });
    expect(lastBody.nonce).toBe("nonce-1");
    expect(lastBody.enforce_nonce).toBe(true);

    // editInteractionOriginal retries 404 on fast deferred ACK race
    let origAttempts = 0;
    const raceClient = createDiscordClient(
      "bot-secret",
      vi.fn(async () => {
        origAttempts += 1;
        if (origAttempts === 1) return new Response("Unknown Message", { status: 404 });
        return Response.json({ id: "orig-ok" });
      }) as unknown as typeof fetch
    );
    await raceClient.editInteractionOriginal("app1", "tok1", "Opened!");
    expect(origAttempts).toBe(2);
  });
});
