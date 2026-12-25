import { describe, expect, it, vi } from "vitest";
import {
  detectImageMime,
  evaluateVisionPayload,
  generateVerifyCode,
  isAllowedDiscordAttachmentUrl,
  parseBase64DataUrl,
  signVerifiedIgnToken,
  verifyScreenshotWithGemini,
  verifyVerifiedIgnToken
} from "../src/verify.ts";
import worker from "../src/index.ts";
import { createRoom } from "../src/state.ts";
import type { Env, RoomState } from "../src/types.ts";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY_PNG_URI = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

describe("speech-bubble IGN verification & 1-to-1 lock", () => {
  it("validates codes, image MIME types, Discord attachment hosts, vision rules, and HMAC tokens", async () => {
    expect(generateVerifyCode()).toMatch(/^ML-\d{4}$/);
    expect(detectImageMime(TINY_PNG_BYTES)).toBe("image/png");
    expect(detectImageMime(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(parseBase64DataUrl(TINY_PNG_URI)?.mime).toBe("image/png");
    expect(parseBase64DataUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();

    expect(isAllowedDiscordAttachmentUrl("https://cdn.discordapp.com/attachments/1/2/shot.png")).toBe(true);
    expect(isAllowedDiscordAttachmentUrl("https://media.discordapp.net/attachments/1/2/shot.png")).toBe(true);
    expect(isAllowedDiscordAttachmentUrl("https://evil.example.com/shot.png")).toBe(false);
    expect(isAllowedDiscordAttachmentUrl("http://cdn.discordapp.com/attachments/1/2/shot.png")).toBe(false);

    expect(
      evaluateVisionPayload(
        {
          isGameScreenshot: true,
          sameCharacter: true,
          detectedNameplate: "RaskinRobbi",
          detectedSpeech: "ML-4829"
        },
        "raskinrobbi",
        "ML-4829"
      ).ok
    ).toBe(true);

    expect(
      evaluateVisionPayload(
        {
          isGameScreenshot: false,
          sameCharacter: true,
          detectedNameplate: "RaskinRobbi",
          detectedSpeech: "ML-4829"
        },
        "RaskinRobbi",
        "ML-4829"
      ).ok
    ).toBe(false);

    expect(
      evaluateVisionPayload(
        {
          isGameScreenshot: true,
          sameCharacter: true,
          detectedNameplate: "WrongGuy",
          detectedSpeech: "ML-4829"
        },
        "RaskinRobbi",
        "ML-4829"
      ).ok
    ).toBe(false);

    expect(
      evaluateVisionPayload(
        {
          isGameScreenshot: true,
          sameCharacter: true,
          detectedNameplate: "RaskinRobbi",
          detectedSpeech: "hello world"
        },
        "RaskinRobbi",
        "ML-4829"
      ).ok
    ).toBe(false);

    // Gemini fallback from 429 on 3.5-flash-lite -> 200 on 3.1-flash-lite
    const modelsCalled: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      modelsCalled.push(url);
      expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-gemini-key");
      if (url.includes("gemini-3.5-flash-lite")) {
        return new Response("rate limited", { status: 429 });
      }
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    isGameScreenshot: true,
                    sameCharacter: true,
                    detectedNameplate: "RaskinRobbi",
                    detectedSpeech: "ML-4829",
                    reason: ""
                  })
                }
              ]
            }
          }
        ]
      });
    }) as unknown as typeof fetch;

    const visRes = await verifyScreenshotWithGemini(
      TINY_PNG_BYTES,
      "image/png",
      "RaskinRobbi",
      "ML-4829",
      "test-gemini-key",
      mockFetch
    );
    expect(visRes.ok).toBe(true);
    expect(modelsCalled).toHaveLength(2);

    // Missing API key fails gracefully
    const noKey = await verifyScreenshotWithGemini(
      TINY_PNG_BYTES,
      "image/png",
      "RaskinRobbi",
      "ML-4829",
      undefined
    );
    expect(noKey.ok).toBe(false);
    expect(noKey.reason).toContain("GEMINI_API_KEY");

    // Verified IGN HMAC token round-trip & tamper rejection
    const tok = await signVerifiedIgnToken(
      {
        ign: "RaskinRobbi",
        world: "Windia",
        ownerId: "web:owner1",
        verifiedAt: 1000,
        exp: Date.now() + 60_000
      },
      "secret-1"
    );
    const verified = await verifyVerifiedIgnToken(tok, "secret-1");
    expect(verified?.ign).toBe("RaskinRobbi");
    expect(await verifyVerifiedIgnToken(tok + "x", "secret-1")).toBeNull();
  });

  it("enforces 1-to-1 IGN lock after Web screenshot verification and attaches verified badge to owner", async () => {
    const rooms = new Map<string, RoomState>();
    const verifiedMap = new Map<string, { ign: string; world: string; ownerId: string; verifiedAt: number }>();
    const challenges = new Map<
      string,
      { ownerId: string; ign: string; world: string; code: string; expiresAt: number; attempts: number }
    >();

    const makeStub = (doName: string) => ({
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/verified-ign") {
          if (init?.method === "PUT") {
            const b = JSON.parse(String(init.body)) as {
              ign: string;
              world: string;
              ownerId: string;
              verifiedAt: number;
            };
            const k = `${b.ign.toLowerCase()}:${b.world}`;
            const cur = verifiedMap.get(k);
            if (cur && cur.ownerId !== b.ownerId) {
              return Response.json({ ok: false, error: "Already owned" }, { status: 409 });
            }
            verifiedMap.set(k, b);
            return Response.json({ ok: true, record: b });
          }
          const k = `${(parsed.searchParams.get("ign") ?? "").toLowerCase()}:${parsed.searchParams.get("world") ?? "Windia"}`;
          return Response.json({ record: verifiedMap.get(k) ?? null });
        }
        if (parsed.pathname === "/verify-challenge") {
          if (init?.method === "POST") {
            const b = JSON.parse(String(init.body)) as { ownerId: string; ign: string; world: string };
            const k = `${b.ownerId}:${b.ign.toLowerCase()}:${b.world}`;
            const ch = {
              ownerId: b.ownerId,
              ign: b.ign,
              world: b.world,
              code: "ML-7392",
              expiresAt: Date.now() + 600_000,
              attempts: 0
            };
            challenges.set(k, ch);
            return Response.json({ ok: true, challenge: ch });
          }
          if (init?.method === "DELETE") {
            const k = `${parsed.searchParams.get("ownerId")}:${(parsed.searchParams.get("ign") ?? "").toLowerCase()}:${parsed.searchParams.get("world")}`;
            challenges.delete(k);
            return Response.json({ ok: true });
          }
        }
        if (parsed.pathname === "/verify-challenge/attempt") {
          const b = JSON.parse(String(init?.body)) as { ownerId: string; ign: string; world: string };
          const k = `${b.ownerId}:${b.ign.toLowerCase()}:${b.world}`;
          const ch = challenges.get(k);
          if (!ch) return Response.json({ ok: false, reason: "expired" }, { status: 404 });
          ch.attempts += 1;
          return Response.json({ ok: true, challenge: ch });
        }
        if (parsed.pathname === "/directory") {
          return Response.json({ ok: true, entry: null, rooms: [] });
        }
        if (parsed.pathname === "/command") {
          const cmd = JSON.parse(String(init?.body)) as { type: string; [k: string]: unknown };
          if (cmd.type === "open_web") {
            const created = createRoom({
              roomId: String(cmd.roomId),
              guildId: "web",
              channelId: String(cmd.webCode),
              mapSlug: String(cmd.mapSlug),
              mapName: String(cmd.mapName),
              shortName: String(cmd.shortName),
              ch: Number(cmd.ch),
              world: "Windia",
              spots: cmd.spots as Array<{ label: string; x: number; y: number }>,
              creator: cmd.creator as RoomState["spots"][0]["occupant"] & object,
              now: Date.now()
            });
            created.source = "web";
            rooms.set(doName, created);
            return Response.json({ ok: true, reply: "Opened!", state: created });
          }
        }
        return Response.json({ ok: true });
      })
    });

    const stubs = new Map<string, ReturnType<typeof makeStub>>();
    const env = {
      DISCORD_PUBLIC_KEY: "00".repeat(32),
      DISCORD_BOT_TOKEN: "verify-secret",
      DISCORD_APPLICATION_ID: "app1",
      GEMINI_API_KEY: "fake-gemini-key",
      MAP_ROOMS: {
        idFromName: vi.fn((n: string) => n),
        get: vi.fn((n: string) => {
          let s = stubs.get(n);
          if (!s) {
            s = makeStub(n);
            stubs.set(n, s);
          }
          return s;
        })
      }
    } as unknown as Env;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("classicrank.com/api/v1/characters/RaskinRobbi")) {
        return Response.json({
          data: {
            world: "windia",
            name: "RaskinRobbi",
            level: 105,
            job: "Priest",
            photo: "https://classicrank.com/api/avatar/windia/RaskinRobbi?v=1"
          }
        });
      }
      if (url.includes("classicrank.com/api/avatar/windia/RaskinRobbi")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://classicrank.com/photos/777.png?v=1" }
        });
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "Checking speech bubble and nameplate..." },
                  {
                    text: JSON.stringify({
                      isGameScreenshot: true,
                      sameCharacter: true,
                      detectedNameplate: "RaskinRobbi",
                      detectedSpeech: "ML-7392",
                      reason: ""
                    })
                  }
                ]
              }
            }
          ]
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      // 1. Start challenge
      const startRes = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/verify/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ownerId: "web:realowner", ign: "RaskinRobbi", world: "Windia" })
        }),
        env
      );
      expect(startRes.status).toBe(200);
      const startData = (await startRes.json()) as { ok: boolean; code: string };
      expect(startData.code).toBe("ML-7392");

      // 2. Without server GEMINI_API_KEY, /verify/submit returns 503 VERIFY_UNAVAILABLE (never proxies user keys!)
      const envNoServerKey = { ...env, GEMINI_API_KEY: undefined } as unknown as Env;
      const missingKeyRes = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/verify/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ownerId: "web:realowner",
            ign: "RaskinRobbi",
            world: "Windia",
            imageDataUrl: TINY_PNG_URI,
            geminiApiKey: "AQ.Ab8RN6UserKeyMustNotBeProxied123456"
          })
        }),
        envNoServerKey
      );
      expect(missingKeyRes.status).toBe(503);

      // With server GEMINI_API_KEY configured, verification succeeds and returns signed verifiedToken!
      const subRes = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/verify/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ownerId: "web:realowner",
            ign: "RaskinRobbi",
            world: "Windia",
            imageDataUrl: TINY_PNG_URI
          })
        }),
        env
      );
      expect(subRes.status).toBe(200);
      const subData = (await subRes.json()) as { ok: boolean; verified: boolean; verifiedToken: string };
      expect(subData.verified).toBe(true);
      expect(subData.verifiedToken).toBeTruthy();

      // 3. Impersonator WITHOUT verifiedToken is BLOCKED (403) from creating a queue as RaskinRobbi!
      const impostorRes = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/rooms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mapSlug: "rotting2",
            ch: 15,
            world: "Windia",
            creator: { id: "web_impostor", ign: "RaskinRobbi" }
          })
        }),
        env
      );
      expect(impostorRes.status).toBe(403);

      // 4. Real owner WITH verifiedToken succeeds and gets verified: true on the board!
      const ownerRes = await worker.fetch(
        new Request("https://queue.maplelounge.app/api/web/rooms", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mapSlug: "rotting2",
            ch: 15,
            world: "Windia",
            creator: {
              id: "web_real",
              ign: "RaskinRobbi",
              verifiedToken: subData.verifiedToken
            }
          })
        }),
        env
      );
      expect(ownerRes.status).toBe(201);
      const ownerData = (await ownerRes.json()) as { state: RoomState };
      expect(ownerData.state.spots[0]?.occupant?.verified).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
