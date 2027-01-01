import { afterEach, describe, expect, it, vi } from "vitest";
import { clearClassicRankCache } from "../src/classicrank.ts";
import worker from "../src/index.ts";
import { buildDiscordHelpText } from "../src/format.ts";
import { createDiscordClient, DiscordApiError } from "../src/discord-api.ts";
import { createRoom, joinQueue, seatOrMoveUser } from "../src/state.ts";
import { claimVerifiedIgn, signWebToken, verifyWebToken } from "../src/web-api.ts";
import { signVerifiedIgnToken } from "../src/verify.ts";
import { resolvePreset } from "../src/presets.ts";
import { buildCustomId } from "../src/discord-security.ts";
import type { Env, RoomState } from "../src/types.ts";
import { createRoomNamespace } from "./shims/sqlite-state.ts";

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
    const roomNow = Date.now();
    const roomCreator = { id: "u1", name: "BabyMilo", avatar: null };
    const createdRoom = createRoom({
      roomId: "room77",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 7,
      world: "Windia",
      spots: preset.spots,
      creator: roomCreator,
      now: roomNow
    });
    const joinedRoom = joinQueue(createdRoom, roomCreator, roomNow);
    if (!joinedRoom.ok) throw new Error(joinedRoom.error);
    const seatedRoom = seatOrMoveUser(joinedRoom.state, roomCreator.id, 0, roomCreator.id, false, roomNow);
    if (!seatedRoom.ok) throw new Error(seatedRoom.error);
    const room = seatedRoom.state;
    room.messageId = "msg-77";

    const sentCmds: Array<{ type: string; [k: string]: unknown }> = [];
    let failDO = false;
    const fakeStub = {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        if (failDO) return new Response("boom", { status: 500 });
        if (url.includes("/profile")) {
          const uid = new URL(url).searchParams.get("userId") ?? "";
          if (uid === "u1") {
            return Response.json({
              profile: {
                userId: "u1",
                ign: "BabyMilo",
                world: "Windia",
                job: "Hunter",
                level: 94,
                photoUrl: "https://classicrank.com/photos/10171.png",
                updatedAt: 1
              }
            });
          }
          return Response.json({ profile: null });
        }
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
      const url = String(input);
      if (url.includes("/webhooks/app1/")) {
        webhookEdits.push(String(init?.body));
      }
      if (url.includes("classicrank.com/api/v1/characters/Asianeu")) {
        return Response.json({
          data: {
            world: "windia",
            name: "Asianeu",
            level: 94,
            job: "Hunter",
            photo: "https://classicrank.com/api/avatar/windia/Asianeu?v=1"
          }
        });
      }
      if (url.includes("classicrank.com/api/avatar/windia/Asianeu")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://classicrank.com/photos/10171.png?v=1" }
        });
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
        { custom_id: "mq:room77:join_pick", values: ["any"], expectedType: "join" },
        { custom_id: "mq:room77:leave", expectedType: "leave" },
        { custom_id: "mq:room77:fill:1", expectedType: "fill" },
        { custom_id: "mq:room77:claim:1", expectedType: "claim" },
        { custom_id: "mq:room77:claim_leader", expectedType: "claim_leader" },
        { custom_id: "mq:room77:bump", expectedType: "bump" },
        { custom_id: "mq:room77:offer_to:u2", values: ["1"], expectedType: "fill" },
        { custom_id: "mq:room77:seat_to:u2", values: ["1"], expectedType: "seat_move" },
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

      // ? Help is ephemeral and needs neither a linked IGN nor a room
      sentCmds.length = 0;
      for (const custom_id of ["mq:launcher:help", "mq:room77:help", "mq:gone:help"]) {
        const res = await worker.fetch(
          await signedRequest(kp, {
            id: `i-help-${custom_id}`,
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u-noign", username: "NoIgnUser" }, permissions: "0" },
            data: { custom_id }
          }),
          env
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { type: number; data: { flags: number; content: string } };
        expect(body.type).toBe(4);
        expect(body.data.flags).toBe(64);
        expect(body.data.content).toBe(buildDiscordHelpText());
      }
      expect(sentCmds).toHaveLength(0);

      // Unlinked user is gated on Join with a 1-click Link My IGN button, but can still Leave
      sentCmds.length = 0;
      const unlinkedJoin = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-unlinked-join",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            message: { id: "msg-77" },
            member: { user: { id: "u-noign", username: "NoIgnUser" }, permissions: "0" },
            data: { custom_id: "mq:room77:join" }
          }),
          env
        )
      ).json()) as { data: { content: string; components?: unknown[] } };
      expect(JSON.stringify(unlinkedJoin.data)).toContain("mq:launcher:ign_modal:room77");
      expect(JSON.stringify(unlinkedJoin.data.components)).toContain("platforms");
      expect(sentCmds).toHaveLength(0);

      const unlinkedLeave = await worker.fetch(
        await signedRequest(kp, {
          id: "i-unlinked-leave",
          type: 3,
          token: "t",
          guild_id: "g1",
          channel_id: "c1",
          message: { id: "msg-77" },
          member: { user: { id: "u-noign", username: "NoIgnUser" }, permissions: "0" },
          data: { custom_id: "mq:room77:leave" }
        }),
        env
      );
      expect(unlinkedLeave.status).toBe(200);
      expect(sentCmds[0]?.type).toBe("leave");

      // Old boards' move/remove buttons open the unified Manage Players list
      for (const action of ["manage_players", "move_menu", "remove_menu"]) {
        const res = (await (
          await worker.fetch(
            await signedRequest(kp, {
              id: `i-${action}`,
              type: 3,
              token: "t",
              guild_id: "g1",
              channel_id: "c1",
              message: { id: "msg-77" },
              member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
              data: { custom_id: `mq:room77:${action}` }
            }),
            env
          )
        ).json()) as { type: number; data: { content: string; components?: unknown[] } };
        expect(res.type).toBe(4);
        expect(res.data.content).toContain("Move Players");
        expect(JSON.stringify(res.data.components)).toContain("mq:room77:mp_pick");
      }

      // Removed Maple Chat custom_id is cleanly rejected
      const removedMaple = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-removed-maple",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            message: { id: "msg-77" },
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:maple" }
          }),
          env
        )
      ).json()) as { data: { content: string } };
      expect(removedMaple.data.content).toContain("Invalid button payload");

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

      const savedTemplates = new Map<string, unknown>();
      const origStubFetch = fakeStub.fetch;
      fakeStub.fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/template")) {
          if (init?.method === "PUT") {
            const body = JSON.parse(String(init.body)) as { mapSlug: string; spots: unknown };
            savedTemplates.set(body.mapSlug, body.spots);
            return Response.json({ ok: true });
          }
          const slug = new URL(url).searchParams.get("mapSlug") ?? "";
          return Response.json({ spots: savedTemplates.get(slug) ?? null });
        }
        return origStubFetch(url, init);
      });

      // Edit Spots returns ephemeral Link Button to Visual Pin Editor + Text Edit fallback
      const editSpotsLink = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-editspots",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:editspots" }
          }),
          env
        )
      ).json()) as {
        type: number;
        data: { components: Array<{ components: Array<{ url?: string; custom_id?: string }> }> };
      };
      expect(editSpotsLink.type).toBe(4);
      const editorUrl = editSpotsLink.data.components[0]?.components[0]?.url;
      expect(editorUrl).toMatch(/^https:\/\/worker\.test\/editor\?token=/);

      // Opening the signed Visual Pin Editor URL renders HTML; bad/missing token returns 401
      const pageRes = await worker.fetch(new Request(editorUrl!), env);
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain("Visual Pin Editor");
      expect(html).toContain("Perilous Descent III");

      const badPage = await worker.fetch(new Request("https://worker.test/editor?token=tampered.sig"), env);
      expect(badPage.status).toBe(401);

      // Saving dragged spots via POST /api/editor/save updates the room and saves guild template
      const parsedToken = new URL(editorUrl!).searchParams.get("token")!;
      sentCmds.length = 0;
      const saveRes = await worker.fetch(
        new Request("https://worker.test/api/editor/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: parsedToken,
            saveDefault: true,
            spots: [
              { label: "Top", x: 0.35, y: 0.2 },
              { label: "Bot-L", x: 0.25, y: 0.9 },
              { label: "Bot-R", x: 0.75, y: 0.9 }
            ]
          })
        }),
        env
      );
      expect(saveRes.status).toBe(200);
      expect(sentCmds[0]).toMatchObject({ type: "edit_spots" });
      expect(savedTemplates.has("pd3")).toBe(true);

      // Text Edit button still opens the prefilled Label@X/Y Discord modal
      const editSpotsModal = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-editspots-text",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:editspots_text" }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(editSpotsModal.type).toBe(9);
      expect(editSpotsModal.data.custom_id).toBe("mq:room77:editspots_modal");

      sentCmds.length = 0;
      savedTemplates.clear();
      const editSpotsSub = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-editspots-sub",
            type: 5,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: {
              custom_id: "mq:room77:editspots_modal",
              components: [
                {
                  type: 1,
                  components: [
                    {
                      type: 4,
                      custom_id: "spots",
                      value: "Top@36/21\nMid-R@80/42\nLower@56/68\nBot-L@26/90\nBot-R@74/90"
                    }
                  ]
                },
                { type: 1, components: [{ type: 4, custom_id: "save_default", value: "yes" }] }
              ]
            }
          }),
          env
        )
      ).json()) as { data: { content: string } };
      expect(sentCmds[0]).toMatchObject({ type: "edit_spots" });
      expect(savedTemplates.has("pd3")).toBe(true);
      expect(editSpotsSub.data.content).toContain("Saved as this server's default");

      // + Add IGN opens modal and submitting adds ClassicRank guest directly to Spot 2
      const addIgnBtn = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-addign",
            type: 3,
            token: "t",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: { custom_id: "mq:room77:addign" }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(addIgnBtn.type).toBe(9);
      expect(addIgnBtn.data.custom_id).toBe("mq:room77:addign_modal");

      sentCmds.length = 0;
      webhookEdits.length = 0;
      const addIgnSub = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-addign-sub",
            type: 5,
            token: "t-guest",
            guild_id: "g1",
            channel_id: "c1",
            member: { user: { id: "u1", username: "BabyMilo" }, permissions: "0" },
            data: {
              custom_id: "mq:room77:addign_modal",
              components: [
                { type: 18, component: { type: 4, custom_id: "ign", value: "Asianeu" } },
                { type: 18, component: { type: 4, custom_id: "spot", value: "2" } },
                { type: 18, component: { type: 3, custom_id: "train", values: ["90"] } }
              ]
            }
          }),
          env,
          ctx
        )
      ).json()) as { type: number; data: { flags: number } };
      expect(addIgnSub.type).toBe(5);
      await Promise.all(bgTasks.splice(0));
      expect(sentCmds[0]).toMatchObject({
        type: "add_guest",
        spotIndex: 1,
        trainMinutes: 90,
        guest: {
          id: "guest_asianeu",
          ign: "Asianeu",
          maplePhotoUrl: "https://classicrank.com/photos/10171.png?v=1"
        }
      });
      expect(webhookEdits[0]).toContain("ClassicRank portrait loaded");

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
          data: { custom_id: "mq:room77:leave" }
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

  it("handles /map panel, clickable launcher modals, and thread-per-map creation", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)
    );

    const doNames: string[] = [];
    const sentCmds: Array<{ type: string; [k: string]: unknown }> = [];
    const savedProfiles = new Map<string, unknown>();
    let openResult = { ok: true, reply: "Opened!" };
    const fakeStub = {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/profile")) {
          const parsedUrl = new URL(url);
          if (init?.method === "PUT") {
            const prof = JSON.parse(String(init.body)) as { userId: string };
            savedProfiles.set(prof.userId, prof);
            return Response.json({ ok: true });
          }
          if (init?.method === "DELETE") {
            savedProfiles.delete(parsedUrl.searchParams.get("userId") ?? "");
            return Response.json({ ok: true });
          }
          const uid = parsedUrl.searchParams.get("userId") ?? "";
          return Response.json({ profile: savedProfiles.get(uid) ?? null });
        }
        const body = JSON.parse(String(init?.body));
        sentCmds.push(body);
        return Response.json(openResult);
      })
    };

    const env = {
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_APPLICATION_ID: "app1",
      MAP_ROOMS: {
        idFromName: vi.fn((name: string) => {
          doNames.push(name);
          return `id:${name}`;
        }),
        get: vi.fn(() => fakeStub)
      }
    } as unknown as Env;

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => bgTasks.push(p))
    } as unknown as ExecutionContext;

    const discordCalls: Array<{ method: string; url: string; body?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      discordCalls.push({ method, url, body: init?.body ? String(init.body) : undefined });
      if (method === "POST" && url.endsWith("/channels/c-queue/threads")) {
        return Response.json({ id: "thread-99" });
      }
      if (method === "PUT" && url.includes("/thread-members/")) {
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH" && url.endsWith("/channels/thread-99")) {
        return Response.json({ id: "thread-99", archived: true });
      }
      if (url.includes("classicrank.com/api/v1/characters/Asianeu")) {
        return Response.json({
          data: {
            world: "windia",
            name: "Asianeu",
            level: 94,
            job: "Hunter",
            photo: "https://classicrank.com/api/avatar/windia/Asianeu?v=1"
          }
        });
      }
      if (url.includes("classicrank.com/api/avatar/windia/Asianeu")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://classicrank.com/photos/10171.png?v=1" }
        });
      }
      return Response.json({ id: "msg-launcher" });
    }) as unknown as typeof fetch;

    const fullPerms = String(
      (1n << 10n) | (1n << 11n) | (1n << 15n) | (1n << 35n) | (1n << 38n)
    );
    const modPerms = String(1n << 4n); // MANAGE_CHANNELS

    try {
      // Non-mod rejected on /map panel
      const nonMod = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-p1",
            type: 2,
            token: "t1",
            guild_id: "g1",
            channel_id: "c-queue",
            channel: { id: "c-queue", type: 0 },
            app_permissions: fullPerms,
            member: { user: { id: "u1", username: "Player" }, permissions: "0" },
            data: { name: "map", options: [{ name: "panel", type: 1 }] }
          }),
          env,
          ctx
        )
      ).json()) as { data: { content: string } };
      expect(nonMod.data.content).toContain("Only a server Mod");

      // Thread channel rejected on /map panel
      const inThread = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-p2",
            type: 2,
            token: "t2",
            guild_id: "g1",
            channel_id: "th1",
            channel: { id: "th1", type: 11 },
            app_permissions: fullPerms,
            member: { user: { id: "u1", username: "Mod" }, permissions: modPerms },
            data: { name: "map", options: [{ name: "panel", type: 1 }] }
          }),
          env,
          ctx
        )
      ).json()) as { data: { content: string } };
      expect(inThread.data.content).toContain("not inside a thread");

      // Mod posting /map panel defers and posts Components V2 launcher
      const panelRes = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-p3",
            type: 2,
            token: "t3",
            guild_id: "g1",
            channel_id: "c-queue",
            channel: { id: "c-queue", type: 0 },
            app_permissions: fullPerms,
            member: { user: { id: "u1", username: "Mod" }, permissions: modPerms },
            data: { name: "map", options: [{ name: "panel", type: 1 }] }
          }),
          env,
          ctx
        )
      ).json()) as { type: number; data: { flags: number } };
      expect(panelRes.type).toBe(5);
      await Promise.all(bgTasks.splice(0));
      expect(
        discordCalls.some(
          (c) =>
            c.method === "POST" &&
            c.url.endsWith("/channels/c-queue/messages") &&
            c.body?.includes("mq:launcher:pick")
        )
      ).toBe(true);

      // Unlinked user picking a preset from Launcher gets gated to link IGN first
      const unlinkedPick = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-pick-unlinked",
            type: 3,
            token: "t4a",
            guild_id: "g1",
            channel_id: "c-queue",
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: { custom_id: "mq:launcher:pick", values: ["rotting2"] }
          }),
          env
        )
      ).json()) as { type: number; data: { content: string } };
      expect(unlinkedPick.type).toBe(4);
      expect(unlinkedPick.data.content).toContain("must link your **MapleStory Classic IGN**");

      // Clicking Link Maple IGN works while unlinked and submitting links u2's ClassicRank profile
      const ignBtn = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-ign-btn",
            type: 3,
            token: "t8",
            guild_id: "g1",
            channel_id: "c-queue",
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: { custom_id: "mq:launcher:ign" }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(ignBtn.type).toBe(9);
      expect(ignBtn.data.custom_id).toBe("mq:launcher:ign_modal");

      sentCmds.length = 0;
      discordCalls.length = 0;
      const ignSub = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-ign-sub",
            type: 5,
            token: "t9",
            guild_id: "g1",
            channel_id: "thread-99",
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: {
              custom_id: "mq:launcher:ign_modal",
              components: [
                { type: 1, components: [{ type: 4, custom_id: "ign", value: "Asianeu" }] },
                { type: 1, components: [{ type: 4, custom_id: "world", value: "Windia" }] }
              ]
            }
          }),
          env,
          ctx
        )
      ).json()) as { type: number; data: { flags: number } };
      expect(ignSub.type).toBe(5);
      await Promise.all(bgTasks.splice(0));
      expect(savedProfiles.get("u2")).toMatchObject({
        ign: "Asianeu",
        photoUrl: "https://classicrank.com/photos/10171.png?v=1"
      });
      expect(sentCmds[0]).toMatchObject({
        type: "refresh_user",
        actor: {
          id: "u2",
          ign: "Asianeu",
          maplePhotoUrl: "https://classicrank.com/photos/10171.png?v=1"
        }
      });
      expect(
        discordCalls.some(
          (c) => c.url.includes("/webhooks/app1/t9/") && c.body?.includes("Linked **Asianeu**")
        )
      ).toBe(true);

      // Now that u2 has a linked IGN, selecting preset from dropdown opens modal immediately
      const pickRes = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-pick",
            type: 3,
            token: "t4",
            guild_id: "g1",
            channel_id: "c-queue",
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: { custom_id: "mq:launcher:pick", values: ["rotting2"] }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(pickRes.type).toBe(9);
      expect(pickRes.data.custom_id).toBe("mq:launcher:open_modal:rotting2");

      // Clicking + Custom Map opens custom modal immediately
      const customRes = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-custom",
            type: 3,
            token: "t5",
            guild_id: "g1",
            channel_id: "c-queue",
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: { custom_id: "mq:launcher:custom" }
          }),
          env
        )
      ).json()) as { type: number; data: { custom_id: string } };
      expect(customRes.type).toBe(9);
      expect(customRes.data.custom_id).toBe("mq:launcher:open_modal:custom");

      // Submitting preset modal with custom spot names preserves preset slug & vertical coordinates
      discordCalls.length = 0;
      sentCmds.length = 0;
      doNames.length = 0;
      const submitRes = (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: "i-sub1",
            type: 5,
            token: "t6",
            guild_id: "g1",
            channel_id: "c-queue",
            channel: { id: "c-queue", type: 0 },
            app_permissions: fullPerms,
            member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
            data: {
              custom_id: "mq:launcher:open_modal:rotting2",
              components: [
                { type: 1, components: [{ type: 4, custom_id: "ch", value: "7" }] },
                { type: 1, components: [{ type: 4, custom_id: "world", value: "z" }] },
                {
                  type: 1,
                  components: [
                    {
                      type: 4,
                      custom_id: "platforms",
                      value: "Spore/Mye, Mye/Dusk, Dusk Mid, Dusk Bot"
                    }
                  ]
                }
              ]
            }
          }),
          env,
          ctx
        )
      ).json()) as { type: number; data: { flags: number } };
      expect(submitRes.type).toBe(5);
      await Promise.all(bgTasks.splice(0));

      expect(doNames).toContain("g1:thread-99");
      expect(doNames).toContain("g1:profiles");
      expect(sentCmds[0]).toMatchObject({
        type: "open",
        channelId: "thread-99",
        mapSlug: "rotting2",
        ch: 7,
        world: "Zenith",
        spots: [
          { label: "Spore/Mye", x: 0.5, y: 0.16 },
          { label: "Mye/Dusk", x: 0.5, y: 0.39 },
          { label: "Dusk Mid", x: 0.5, y: 0.62 },
          { label: "Dusk Bot", x: 0.5, y: 0.86 }
        ]
      });
      expect(
        discordCalls.some((c) => c.method === "PUT" && c.url.endsWith("/channels/thread-99/thread-members/u2"))
      ).toBe(true);
      expect(
        discordCalls.some((c) => c.url.includes("/webhooks/app1/t6/") && c.body?.includes("<#thread-99>"))
      ).toBe(true);

      // Failed DO open cleans up by archiving the empty thread
      discordCalls.length = 0;
      openResult = { ok: false, reply: "Could not post board." };
      await worker.fetch(
        await signedRequest(kp, {
          id: "i-sub2",
          type: 5,
          token: "t7",
          guild_id: "g1",
          channel_id: "c-queue",
          channel: { id: "c-queue", type: 0 },
          app_permissions: fullPerms,
          member: { user: { id: "u2", username: "Grinder" }, permissions: "0" },
          data: {
            custom_id: "mq:launcher:open_modal:custom",
            components: [
              { type: 1, components: [{ type: 4, custom_id: "map", value: "My Secret Map" }] },
              { type: 1, components: [{ type: 4, custom_id: "ch", value: "12" }] },
              { type: 1, components: [{ type: 4, custom_id: "world", value: "Windia" }] },
              { type: 1, components: [{ type: 4, custom_id: "platforms", value: "Top, Bot" }] }
            ]
          }
        }),
        env,
        ctx
      );
      await Promise.all(bgTasks.splice(0));
      expect(
        discordCalls.some(
          (c) =>
            c.method === "PATCH" &&
            c.url.endsWith("/channels/thread-99") &&
            c.body?.includes('"archived":true')
        )
      ).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Discord ClassicRank verification", () => {
  const code = "LOUNGE-ABC123";

  function expectSyncButton(components: unknown) {
    const [row] = components as Array<{ components: Array<{ style: number; label: string; url: string }> }>;
    const button = row!.components[0]!;
    expect(button).toMatchObject({ style: 5, label: "🌐 Sync ✓ to Website" });
    expect(button.url).toMatch(/^https:\/\/maplelounge\.app\/#sync-pass=mlh1\./);
    expect(button.url.length).toBeLessThan(512);
  }

  async function setup() {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pubHex = bytesToHex(new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer));
    const profiles = new Map<string, { userId: string; verified?: boolean }>();
    const claims = new Map<string, { ownerId: string }>();
    const sentCmds: Array<{ type: string; actor?: { verified?: boolean } }> = [];
    const calls: string[] = [];
    const edits: Array<{ content: string; components?: unknown[] }> = [];
    let shown = "";
    const upstream = {
      discord: () => Response.json({ data: [] as unknown[] }),
      start: () => Response.json({ data: { status: "pending", code, scanner: "Scanner" } }, { status: 201 }),
      poll: (): Response =>
        Response.json({
          data: { status: "pending", code, name: "Alpha", world: "windia", ref: "discord:42", scanner: "Scanner" }
        }),
      swap: () => Response.json({ data: { status: "pending", code, scanner: "Other" } })
    };
    const preset = resolvePreset("pd3")!;
    const room = createRoom({
      roomId: "room1",
      guildId: "g1",
      channelId: "c1",
      mapSlug: preset.slug,
      mapName: preset.name,
      shortName: preset.shortName,
      ch: 7,
      world: "Windia",
      spots: preset.spots,
      creator: { id: "42", name: "Tester", avatar: null },
      now: Date.now()
    });
    const stub = {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/profile") {
          if (init?.method === "PUT") {
            const b = JSON.parse(String(init.body)) as { userId: string };
            profiles.set(b.userId, b);
            return Response.json({ ok: true });
          }
          return Response.json({ profile: profiles.get(parsed.searchParams.get("userId") ?? "") ?? null });
        }
        if (parsed.pathname === "/verified-ign") {
          if (init?.method === "PUT") {
            const b = JSON.parse(String(init.body)) as { ign: string; ownerId: string };
            const cur = claims.get(b.ign.toLowerCase());
            if (cur && cur.ownerId !== b.ownerId) {
              return Response.json({ ok: false, error: "IGN is already verified by another player." }, { status: 409 });
            }
            claims.set(b.ign.toLowerCase(), b);
            return Response.json({ ok: true, record: b });
          }
          return Response.json({ record: claims.get((parsed.searchParams.get("ign") ?? "").toLowerCase()) ?? null });
        }
        if (parsed.pathname === "/state") return Response.json({ state: room });
        if (parsed.pathname === "/directory") return Response.json({ ok: true });
        sentCmds.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, reply: "ok" });
      })
    };
    const env = {
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_APPLICATION_ID: "app1",
      CLASSICRANK_API_KEY: "cr-key",
      MAP_ROOMS: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => stub) }
    } as unknown as Env;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/webhooks/")) {
        const edit = JSON.parse(String(init?.body)) as { content: string };
        edits.push(edit);
        shown = edit.content;
        return Response.json({ id: "m1" });
      }
      if (url.includes("/api/v1/characters/")) {
        return Response.json({ data: { world: "windia", name: "Alpha", photo: "https://classicrank.com/photos/1.png" } });
      }
      calls.push(url.split("/api/v1")[1]!);
      if (url.includes("/verify/discord/")) return upstream.discord();
      if (url.endsWith("/swap")) return upstream.swap();
      if (url.endsWith("/verify")) return upstream.start();
      return upstream.poll();
    }) as unknown as typeof fetch;

    const bg: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => bg.push(p) } as unknown as ExecutionContext;
    const send = async (type: number, data: unknown) => {
      const res = await worker.fetch(
        await signedRequest(kp, {
          id: "i1",
          type,
          token: "tok",
          guild_id: "g1",
          channel_id: "c1",
          member: { user: { id: "42", username: "Tester" }, permissions: "0" },
          ...(type === 3 ? { message: { id: "m1", content: shown } } : {}),
          data
        }),
        env,
        ctx
      );
      await Promise.all(bg.splice(0));
      return (await res.json()) as { type: number; data?: { flags?: number; components?: unknown } };
    };
    const slash = (name: string, options: unknown[] = []) =>
      send(2, { name: "map", options: [{ name, type: 1, options }] });
    const link = () => slash("ign", [{ name: "name", type: 3, value: "Alpha" }]);
    const press = (action: string) => send(3, { custom_id: `mq:verify:${action}:${code}` });
    return { profiles, claims, sentCmds, calls, edits, upstream, send, slash, link, press, room };
  }

  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearClassicRankCache();
  });

  it("auto-verifies a linked IGN that this Discord account verified on ClassicRank", async () => {
    const { upstream, link, edits, claims, profiles, sentCmds } = await setup();
    upstream.discord = () => Response.json({ data: [{ name: "alpha", world: "windia" }] });
    await link();
    expect(edits[0]?.content).toContain("✓ Auto-verified via ClassicRank!");
    expect(claims.get("alpha")?.ownerId).toBe("discord:42");
    expect(profiles.get("42")?.verified).toBe(true);
    expect(sentCmds[0]).toMatchObject({ type: "refresh_user", actor: { verified: true } });
  });

  it("still links unverified when ClassicRank verification is unreachable or lists another world", async () => {
    const { upstream, link, edits, claims, profiles } = await setup();
    upstream.discord = () => new Response("down", { status: 500 });
    await link();
    upstream.discord = () => Response.json({ data: [{ name: "Alpha", world: "zenith" }] });
    await link();
    expect(edits.every((e) => e.content.startsWith("Linked **Alpha**"))).toBe(true);
    expect(claims.size).toBe(0);
    expect(profiles.get("42")?.verified).toBe(false);
  });

  it("offers the sync button only on ephemeral verified replies", async () => {
    const { upstream, link, slash, send, edits, sentCmds } = await setup();
    await link();
    expect(JSON.stringify(edits.at(-1)?.components)).toContain("mq:launcher:verify");
    expect(JSON.stringify(edits.at(-1)?.components)).not.toContain("mlh1.");

    upstream.discord = () => Response.json({ data: [{ name: "Alpha", world: "windia" }] });
    expect((await link()).data?.flags).toBe(64);
    expectSyncButton(edits.at(-1)?.components);

    const modal = await send(5, {
      custom_id: "mq:launcher:ign_modal",
      components: [
        { type: 1, components: [{ type: 4, custom_id: "ign", value: "Alpha" }] },
        { type: 1, components: [{ type: 4, custom_id: "world", value: "Windia" }] }
      ]
    });
    expect(modal.data?.flags).toBe(64);
    expectSyncButton(edits.at(-1)?.components);

    const again = await slash("verify");
    expect(again.data?.flags).toBe(64);
    expectSyncButton(again.data?.components);

    // Room commands feed the public boards
    expect(JSON.stringify(sentCmds)).not.toContain("mlh1.");
  });

  it("adds a handoff pass to Open in Web for verified users only", async () => {
    const { upstream, link, send } = await setup();
    const openWeb = async () => {
      const res = await send(3, { custom_id: buildCustomId("room1", "open_web") });
      expect(res.data?.flags).toBe(64);
      return (res.data!.components as Array<{ components: Array<{ url: string }> }>)[0]!.components[0]!.url;
    };
    await link();
    const unverified = await openWeb();
    expect(unverified).toContain("#queue/");
    expect(unverified).not.toContain("&vp=");

    upstream.discord = () => Response.json({ data: [{ name: "Alpha", world: "windia" }] });
    await link();
    const verified = await openWeb();
    expect(verified).toMatch(/#queue\/[a-z0-9]+\?t=[^&]+&vp=mlh1\./);
    expect(verified.length).toBeLessThanOrEqual(512);
  });

  it("adds a handoff pass to the Join Queue and Map Settings web links", async () => {
    const { upstream, link, send, room } = await setup();
    upstream.discord = () => Response.json({ data: [{ name: "Alpha", world: "windia" }] });
    await link();
    room.queue.push({ user: { id: "42", name: "Alpha", avatar: null }, joinedAt: Date.now() });
    room.leaderId = "42";
    for (const action of ["join", "manage"] as const) {
      const res = await send(3, { custom_id: buildCustomId("room1", action) });
      expect(res.data?.flags).toBe(64);
      expect(JSON.stringify(res.data?.components)).toMatch(/#queue\/[a-z0-9]+\?t=[^&"]+&vp=mlh1\./);
    }
  });

  it("verifies instantly from /map verify", async () => {
    const { upstream, link, slash, edits, claims } = await setup();
    await link();
    upstream.start = () => Response.json({ data: { status: "verified", via: "classicrank", name: "Alpha" } });
    expect((await slash("verify")).type).toBe(5);
    expect(edits.at(-1)?.content).toBe("✓ **Alpha** (Windia) verified instantly via ClassicRank!\nKeep this link private (expires in 5m).");
    expectSyncButton(edits.at(-1)?.components);
    expect(claims.get("alpha")?.ownerId).toBe("discord:42");
  });

  it("handles the board Verify IGN button for unlinked, unverified, and verified users", async () => {
    const { upstream, link, send, edits } = await setup();

    // Unlinked user clicking Verify IGN opens the Link IGN modal directly
    const unlinked = await send(3, { custom_id: "mq:launcher:verify" });
    expect(unlinked.type).toBe(9);
    expect((unlinked.data as { custom_id?: string }).custom_id).toBe("mq:launcher:ign_modal");

    // Linked but unverified user starts whisper verification with a Change IGN escape hatch
    await link();
    const started = await send(3, { custom_id: "mq:launcher:verify" });
    expect(started.type).toBe(5);
    expect(edits.at(-1)?.content).toContain("in-game whisper");
    expect(JSON.stringify(edits.at(-1)?.components)).toContain("mq:launcher:ign");

    // Already verified user gets Sync to Website + Change IGN
    upstream.discord = () => Response.json({ data: [{ name: "Alpha", world: "windia" }] });
    await link();
    const already = await send(3, { custom_id: "mq:launcher:verify" });
    expect(already.type).toBe(4);
    expect((already.data as { content?: string })?.content).toContain("already **✓ Verified**");
    expectSyncButton(already.data?.components);
    expect(JSON.stringify(already.data?.components)).toContain("mq:launcher:ign");
  });

  it("shows whisper instructions and handles the swap and check buttons", async () => {
    const { upstream, link, slash, press, edits, claims, profiles } = await setup();
    await link();
    await slash("verify");
    expect(edits.at(-1)?.content).toContain("```\n/w Scanner\n```");
    expect(edits.at(-1)?.content).toContain(`\`\`\`\n${code}\n\`\`\``);
    expect(edits.at(-1)?.content).toContain("two separate lines");
    expect(JSON.stringify(edits.at(-1)?.components)).toContain(`mq:verify:check:${code}`);
    expect(JSON.stringify(edits.at(-1)?.components)).toContain(`mq:verify:swap:${code}`);

    expect((await press("swap")).type).toBe(6);
    expect(edits.at(-1)?.content).toContain("```\n/w Other\n```");

    upstream.poll = () =>
      Response.json({
        data: {
          status: "pending",
          code,
          name: "Alpha",
          world: "windia",
          ref: "discord:42",
          scanner: "Scanner",
          heard: { message: "Heard AltMule, not Alpha" }
        }
      });
    await press("check");
    expect(edits.at(-1)?.content).toContain("Heard AltMule, not Alpha");
    expect(claims.size).toBe(0);

    upstream.poll = () =>
      Response.json({ data: { status: "verified", name: "Alpha", world: "windia", ref: "discord:42" } });
    await press("check");
    expect(edits.at(-1)?.content).toContain("Verified Alpha (Windia)");
    expectSyncButton(edits.at(-1)?.components);
    expect(claims.get("alpha")?.ownerId).toBe("discord:42");
    expect(profiles.get("42")?.verified).toBe(true);
  });

  it("never claims from a button whose code belongs to someone else", async () => {
    const { upstream, link, press, edits, claims, calls } = await setup();
    await link();
    upstream.poll = () =>
      Response.json({ data: { status: "verified", name: "Alpha", world: "windia", ref: "discord:99" } });
    await press("check");
    await press("swap");
    expect(edits.at(-1)?.content).toContain("doesn't belong to your check");
    expect(claims.size).toBe(0);
    expect(calls.some((c) => c.endsWith("/swap"))).toBe(false);
  });

  it("keeps the code and Scanner on screen when a button hits a passing failure", async () => {
    const { upstream, link, slash, press, edits } = await setup();
    await link();
    await slash("verify");
    const fail = (body: unknown, status: number) => () => Response.json(body, { status });
    const waiting = upstream.poll;

    for (const [action, broken] of [
      ["swap", () => (upstream.swap = fail({ code: "no_scanner" }, 503))],
      ["swap", () => (upstream.swap = fail({}, 500))],
      ["check", () => (upstream.poll = fail({ code: "no_scanner" }, 503))],
      ["check", () => (upstream.poll = fail({}, 500))]
    ] as const) {
      upstream.poll = waiting;
      broken();
      await press(action);
      const last = edits.at(-1)!;
      expect(last.content).toContain("```\n/w Scanner\n```");
      expect(last.content).toContain(`\`\`\`\n${code}\n\`\`\``);
      expect(last.content.split("⚠️")).toHaveLength(2);
      expect(last.components).toBeUndefined();
    }
  });

  it("removes the buttons on an expired or already-claimed check", async () => {
    const { upstream, link, slash, press, edits, claims } = await setup();
    await link();
    await slash("verify");

    upstream.swap = () => Response.json({ data: { status: "expired" } });
    await press("swap");
    expect(edits.at(-1)).toMatchObject({ components: [] });
    expect(edits.at(-1)?.content).toContain("expired");

    upstream.poll = () => new Response("gone", { status: 404 });
    await press("check");
    expect(edits.at(-1)?.content).toContain("expired");

    upstream.poll = () =>
      Response.json({ data: { status: "verified", name: "Alpha", world: "windia", ref: "discord:42" } });
    claims.set("alpha", { ownerId: "web:faster" });
    await press("check");
    expect(edits.at(-1)?.content).toContain("already verified by another player");
    expect(edits.at(-1)?.components).toEqual([]);
  });

  it("completes verification when a swap finds the whisper already arrived", async () => {
    const { upstream, link, slash, press, edits, claims } = await setup();
    await link();
    await slash("verify");
    upstream.swap = () => Response.json({ data: { status: "verified", code, scanner: "Scanner" } });
    await press("swap");
    expect(edits.at(-1)?.content).toContain("Verified Alpha (Windia)");
    expect(claims.get("alpha")?.ownerId).toBe("discord:42");
  });
});

describe("Manage Players panel and + Add queueing against a real room", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function setup() {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const env = {
      DISCORD_PUBLIC_KEY: bytesToHex(new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)),
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_APPLICATION_ID: "app1"
    } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);
    // ClassicRank is down, except that it knows nobody called "Nobody"
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      Response.json({}, { status: String(input).includes("/characters/Nobody") ? 404 : 503 })));
    for (const [userId, ign] of [["u1", "BabyMilo"], ["u2", "Aimie"]]) {
      await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, ign, world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", updatedAt: 1 })
      });
    }
    const room = () => env.MAP_ROOMS.get("web:abcd1234" as never);
    const command = async (body: unknown) =>
      (await room().fetch("https://room.internal/command", { method: "POST", body: JSON.stringify(body) })).json();
    const state = async () =>
      ((await (await room().fetch("https://room.internal/state")).json()) as { state: RoomState }).state;
    await command({
      type: "open_web", interactionId: "o", roomId: "w_abcd1234", webCode: "abcd1234", mapSlug: "custom",
      mapName: "Map", shortName: "Map", ch: 1, world: "Windia",
      spots: [{ label: "Top", x: 0.2, y: 0.2 }, { label: "Mid", x: 0.5, y: 0.5 }],
      creator: { id: "u1", name: "BabyMilo", ign: "BabyMilo", avatar: null }
    });
    await command({ type: "join", interactionId: "j0", roomId: "w_abcd1234", actor: { id: "u1", name: "BabyMilo", ign: "BabyMilo", avatar: null } });
    await command({ type: "seat_move", interactionId: "s0", roomId: "w_abcd1234", targetUserId: "u1", spotIndex: 0, actorId: "u1", isMod: false });
    await command({ type: "join", interactionId: "j", roomId: "w_abcd1234", actor: { id: "u2", name: "Aimie", ign: "Aimie", avatar: null } });
    let seq = 0;
    const send = async (type: number, data: unknown, userId = "u1") =>
      (await (
        await worker.fetch(
          await signedRequest(kp, {
            id: `x${++seq}`, type, token: "t", guild_id: "g1", channel_id: "c1",
            member: { user: { id: userId, username: userId }, permissions: "0" }, data
          }),
          env
        )
      ).json()) as { type: number; data: { content: string; components?: unknown[] } };
    const press = (action: string, values?: string[], userId?: string) =>
      send(3, { custom_id: `mq:w_abcd1234:${action}`, values }, userId);
    const add = (ign: string, spot: string) =>
      send(5, {
        custom_id: "mq:w_abcd1234:addign_modal",
        components: [
          { type: 1, components: [{ type: 4, custom_id: "ign", value: ign }] },
          { type: 1, components: [{ type: 4, custom_id: "spot", value: spot }] }
        ]
      });
    return { press, add, state, command, send, env };
  }

  it("redeems a private code for multiple Discord managers, including one with no IGN, and rejects stale panels", async () => {
    const { press, send, state } = await setup();
    const share = await press("manager_share");
    expect(share.data).toMatchObject({ flags: 64 });
    const code = share.data.content.split("`")[1]!;
    expect(code).toHaveLength(16);
    const redeem = (id: string) => send(5, {
      custom_id: "mq:w_abcd1234:manager_redeem",
      components: [{ type: 18, component: { type: 4, custom_id: "code", value: code } }]
    }, id);
    const change = (id: string, ch: number) => send(5, {
      custom_id: "mq:w_abcd1234:editch_modal",
      components: [{ type: 18, component: { type: 4, custom_id: "ch", value: String(ch) } }]
    }, id);
    expect((await redeem("u1")).data.content).toContain("· Leader");
    for (const id of ["u2", "u3"]) {
      expect((await press("manager_enter", undefined, id)).type).toBe(9);
      expect((await redeem(id)).data.content).toContain("· Manager");
      const tools = await press("leader_tools", undefined, id);
      expect(JSON.stringify(tools.data.components)).not.toMatch(/manager_share|lt_manage|close/);
      expect(JSON.stringify(tools.data.components)).toContain("editspots");
    }
    await change("u3", 8);
    expect((await state()).ch).toBe(8);
    const guest = (await state()).publicAliases!["u2"]!;
    await press(`mp_seat:${guest}`, ["1"], "u3");
    expect((await state()).spots[1]?.occupant?.id).toBe("u2");
    const tools = async () => JSON.stringify((await press("leader_tools", undefined, "u2")).data.components);
    expect(await tools()).toContain(":claim_leader");
    await press("claim_leader", undefined, "u2");
    expect((await state()).leaderId).toBe("u1");
    expect(await tools()).toContain(":cancel_leader_claim");
    await press("cancel_leader_claim", undefined, "u2");
    await press(`mp_lead:${guest}`, undefined, "u2");
    expect((await state()).leaderId).toBe("u1");
    await press("close", undefined, "u2");
    expect((await state()).status).toBe("active");
    expect((await press("manager_share", undefined, "u2")).data.content).not.toContain(code);
    const updated = await press("manager_rotate");
    expect(updated.type).toBe(7);
    expect(updated.data.content).not.toContain(code);
    expect(JSON.stringify((await press("lt_back", undefined, "u3")).data)).toContain("Enter Manager Code");
    expect((await change("u3", 9)).data.content).toContain("Manager access ended");
    await change("u2", 9);
    expect((await state()).ch).toBe(8);
    expect((await redeem("u3")).data.content).toContain("expired");
    expect(await press("manager_revoke")).toMatchObject({ type: 7, data: { components: [] } });
  });

  it("requires a platform and rejects a named offer when the next player has changed", async () => {
    const { press, state } = await setup();
    const old = (await state()).publicAliases!["u2"]!;
    const choice = await press("join");
    expect(choice).toMatchObject({ type: 9, data: { custom_id: "mq:w_abcd1234:join_pick" } });
    expect(JSON.stringify(choice.data.components)).toContain("When can you start?");
    expect(JSON.stringify(choice.data.components)).not.toContain('"default":true');
    await press("join_pick", ["any", "1"]);
    expect((await state()).queue).toHaveLength(1);
    await press("join_pick", ["1"]);
    await press("leave", undefined, "u2");
    expect((await press(`fill_named:1_${old}`)).data.content).toContain("queue changed");
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    const next = (await state()).publicAliases!["u1"]!;
    await press(`fill_named:1_${next}`);
    expect((await state()).spots[1]!.pendingOffer?.user.id).toBe("u1");
  });

  it("only seats the leader on an empty platform with no eligible waiter", async () => {
    const { press, state } = await setup();
    await press("leave");
    await press("seat_pick", ["0"]);
    expect((await state()).spots[0]!.occupant).toBeNull();
    await press("leave", undefined, "u2");
    await press("seat_pick", ["0"], "u2");
    expect((await state()).spots[0]!.occupant).toBeNull();
    await press("seat_pick", ["0"]);
    expect((await state()).spots[0]!.occupant?.id).toBe("u1");
    expect((await state()).queue).toHaveLength(0);
  });

  it("keeps cover selection private until a separate ping confirmation", async () => {
    const { press, state } = await setup();
    expect(JSON.stringify((await press("cover_menu")).data)).toContain("cover_pick");
    const confirm = await press("cover_pick", ["1"], "u2");
    expect(JSON.stringify(confirm.data)).toContain("ping_cover:1");
    expect(JSON.stringify(confirm.data)).toContain("Ping @here");
    expect((await state()).spots[1]!.coverRequestedAt).toBeFalsy();
  });

  it("submits Discord platform and start delay together and rejects a stale manual offer", async () => {
    const { send, state, press } = await setup();
    const now = Date.now();
    const reply = await send(5, {
      custom_id: "mq:w_abcd1234:join_pick",
      components: [
        { type: 18, component: { type: 3, custom_id: "platforms", values: ["1"] } },
        { type: 18, component: { type: 3, custom_id: "start", values: ["30"] } }
      ]
    });
    expect(reply.type).toBe(4);
    const room = await state();
    expect(room.queue[1]).toMatchObject({ preferredSpots: [1] });
    expect(room.queue[1]?.availableAt).toBeGreaterThanOrEqual(now + 30 * 60_000);
    const id = room.publicAliases!["u1"]!;
    expect((await press(`mp_hand:${id}`, ["1"])).data.content).toContain("starts later");
    await press(`mp_hand:${id}`, ["early_1"]);
    expect((await state()).spots[1]?.pendingOffer?.user.id).toBe("u1");
  });

  it("reports the saved timing when adding a platform to a real player", async () => {
    const { press, send, state } = await setup();
    await press("qpref", ["0"], "u2");
    const response = await send(5, {
      custom_id: "mq:w_abcd1234:addign_modal",
      components: [
        { type: 18, component: { type: 4, custom_id: "ign", value: "Aimie" } },
        { type: 18, component: { type: 4, custom_id: "spot", value: "q2" } },
        { type: 18, component: { type: 3, custom_id: "start", values: ["15"] } }
      ]
    });
    expect(response.data.content).toContain("existing availability was kept");
    expect(response.data.content).not.toContain("Available from");
    expect((await state()).queue[0]?.availableAt).toBeUndefined();
  });

  it("queues a guest with a later start even if the requested spot is open", async () => {
    const { send, state, press } = await setup();
    const now = Date.now();
    await send(5, {
      custom_id: "mq:w_abcd1234:addign_modal",
      components: [
        { type: 18, component: { type: 4, custom_id: "ign", value: "Later" } },
        { type: 18, component: { type: 4, custom_id: "spot", value: "2" } },
        { type: 18, component: { type: 3, custom_id: "start", values: ["15"] } }
      ]
    });
    const room = await state();
    expect(room.spots[1]?.occupant).toBeNull();
    expect(room.queue[1]).toMatchObject({ preferredSpots: [1], user: { ign: "Later" } });
    expect(room.queue[1]!.availableAt).toBeGreaterThanOrEqual(now + 15 * 60_000);
    expect(JSON.stringify((await press("mp_start:guest_later")).data)).toContain("mp_delay");
    await press("mp_delay:guest_later", ["now"]);
    expect((await state()).queue[1]?.availableAt).toBeUndefined();
  });

  it("rejects a stale next-player offer when a higher ranked waiter becomes ready again", async () => {
    const { press, state } = await setup();
    await press("join_pick", ["1"]);
    await press("qstart", ["15"], "u2");
    const next = (await state()).publicAliases!["u1"]!;
    await press("qstart", ["now"], "u2");
    expect((await press(`fill_named:1_${next}`)).data.content).toContain("queue changed");
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    await press("qstart", ["15"], "u2");
    await press(`fill_named:1_${next}`);
    expect((await state()).spots[1]!.pendingOffer?.user.id).toBe("u1");
    expect((await state()).queue[0]?.user.id).toBe("u2");
  });

  it("saves and clears a start time on the player's own queue entry without losing rank", async () => {
    const { press, state } = await setup();
    await press("join_pick", ["1"]);
    const before = (await state()).queue;
    const start = Date.now();
    const result = await press("qstart", ["30"]);
    expect(result.data.content).toContain("Available from <t:");
    const after = (await state()).queue;
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toMatchObject(before[1]!);
    expect(after[1]!.availableAt).toBeGreaterThanOrEqual(start + 30 * 60_000);
    expect(after[1]!.availableAt).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    await press("qstart", ["-1"]);
    expect((await state()).queue).toEqual(after);
    await press("qstart", ["now"]);
    expect((await state()).queue).toEqual(before);
  });

  it("lets a seated player queue elsewhere and asks before Leave drops the seat", async () => {
    const { press, state } = await setup();
    const picker = await press("join");
    expect(JSON.stringify(picker.data.components)).toContain("Any other platform");
    expect((await state()).queue).toHaveLength(1);
    const joined = await press("join_pick", ["any"]);
    expect(JSON.stringify(joined.data.components)).not.toContain("1 · Top");
    const choice = await press("leave");
    expect(JSON.stringify(choice.data.components)).toContain("Leave Queue Only");
    expect((await state()).queue).toHaveLength(2);
    const picked = await press("leave:queue");
    expect(picked.type).toBe(7);
    expect((await state()).queue.map((q) => q.user.id)).toEqual(["u2"]);
    expect((await state()).spots[0]!.occupant?.id).toBe("u1");
  });

  it("lets a seated player pass on an offer without losing their seat", async () => {
    const { press, state } = await setup();
    await press("join_pick", ["any"]);
    const alias = (await state()).publicAliases!["u1"]!;
    await press(`mp_hand:${alias}`, ["1"]);
    const choice = JSON.stringify((await press("leave")).data.components);
    expect(choice).toContain("Decline Offer");
    expect(choice).toContain("Leave Spot & Offer");
    await press("leave:offer");
    expect((await state()).spots[1]!.pendingOffer).toBeNull();
    expect((await state()).spots[0]!.occupant?.id).toBe("u1");
  });

  it("offers a non-manager Request Leadership from Map Settings, and Keep Leader declines it", async () => {
    const { env, press, state } = await setup();
    await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "u99", ign: "Outsider", world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", verified: false, updatedAt: 1 })
    });
    expect(JSON.stringify((await press("manage", undefined, "u99")).data.components)).toContain("👑 Request Leadership (3m)");
    const offer = await press("manage", undefined, "u2");
    expect(JSON.stringify(offer.data.components)).toContain("👑 Request Leadership (3m)");
    expect((await press("claim_leader", undefined, "u2")).data.content).toContain("Requested Party Leader");
    expect((await state()).pendingLeaderClaim?.requester.id).toBe("u2");
    expect(JSON.stringify((await press("manage", undefined, "u2")).data.components)).toContain("✋ Cancel Request");
    expect((await press("cancel_leader_claim")).data.content).toContain("Leadership confirmed");
    expect((await press("manage", undefined, "u2")).data.content).toContain("request again");
  });

  async function verifiedProfile(env: Env, userId: string, ign: string, world: "Windia" | "Zenith") {
    await claimVerifiedIgn(env, ign, world, `discord:${userId}`);
    await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, ign, world, job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", verified: true, updatedAt: 1 })
    });
  }

  async function webAction(env: Env, body: unknown, headers: Record<string, string> = {}) {
    const res = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/rooms/abcd1234/action", {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }),
      env
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  const proofFor = async (ign: string, ownerId: string) => ({
    "X-Verified-Token": await signVerifiedIgnToken(
      { ign, world: "Windia", ownerId, verifiedAt: Date.now(), exp: Date.now() + 60_000 },
      "test-token"
    )
  });

  it("gives a Zenith-verified member no seat, badge or verified web token in a Windia room", async () => {
    const { press, state, env } = await setup();
    await verifiedProfile(env, "u3", "Zed", "Zenith");
    await env.MAP_ROOMS.get("web:abcd1234" as never).fetch("https://room.internal/command", {
      method: "POST",
      body: JSON.stringify({ type: "add_guest", interactionId: "g", roomId: "w_abcd1234", guest: { id: "guest_zed", name: "Zed", ign: "Zed", avatar: null }, spotIndex: 1, actorId: "u1", isMod: false })
    });
    await press("join_pick", ["any"], "u3");
    const after = await state();
    expect(after.spots[1]?.occupant?.id).toBe("guest_zed");
    expect(after.queue.find((q) => q.user.id === "u3")?.user.verified).toBeUndefined();

    const open = JSON.stringify((await press("open_web", undefined, "u3")).data.components);
    const token = decodeURIComponent(open.match(/[?&]t=([^&"]+)/)![1]!);
    expect((await verifyWebToken(token, "test-token"))?.v).toBe(0);
  });

  it("refuses a second place across Web and Discord, and either side can leave", async () => {
    const { press, state, env, command } = await setup();
    await verifiedProfile(env, "u3", "Zed", "Windia");
    await claimVerifiedIgn(env, "Zed", "Windia", "web:zed");
    const proof = await proofFor("Zed", "web:zed");
    await command({ type: "join", interactionId: "w1", roomId: "w_abcd1234", actor: { id: "web_zed", name: "Zed", ign: "Zed", avatar: null, verified: true, verifiedWorld: "Windia" } });

    expect((await press("join_pick", ["any"], "u3")).data.content).toContain("from another device");
    // A Discord-issued web session without a proof header is checked live
    const session = await signWebToken(
      { code: "abcd1234", doName: "web:abcd1234", r: "w_abcd1234", u: "u3", name: "Zed", ign: "Zed", v: 1, m: 0, exp: Date.now() + 60_000 },
      "test-token"
    );
    const second = await webAction(env, { action: "join" }, { Authorization: `Bearer ${session}` });
    expect(second.body.reply).toContain("from another device");
    expect((await press("leave", undefined, "u3")).data.content).toContain("Removed you");
    expect((await state()).queue.some((q) => q.user.id === "web_zed")).toBe(false);

    // And the other way round: seated from Discord, refused and then left from Web
    await press("join_pick", ["any"], "u3");
    const web = await webAction(env, { action: "join", actor: { id: "web_zed2", ign: "Zed" } }, proof);
    expect(web.status).toBe(400);
    expect(web.body.reply).toContain("from another device");
    const left = await webAction(env, { action: "leave" }, proof);
    expect(left.body.ok).toBe(true);
    expect((await state()).queue.some((q) => q.user.id === "u3")).toBe(false);
  });

  it("names web players instead of mentioning them when offering or removing", async () => {
    const { press, state, command } = await setup();
    await command({ type: "remove", interactionId: "r0", roomId: "w_abcd1234", targetUserId: "u2", actorId: "u1", isMod: false });
    await command({ type: "join", interactionId: "w1", roomId: "w_abcd1234", actor: { id: "web_amy", name: "Amy", ign: "Amy", avatar: null } });
    const offered = (await press("fill:1")).data.content;
    expect(offered).toContain("to **Amy**");
    const alias = (await state()).publicAliases!["web_amy"]!;
    const removed = (await press(`mp_remove:${alias}`)).data.content;
    expect(removed).toContain("Cancelled **Amy**'s offer");
    expect(offered + removed).not.toContain("<@web_");
  });

  it("rejects non-finite spot coordinates from the Web", async () => {
    const { env, state } = await setup();
    const session = await signWebToken(
      { code: "abcd1234", doName: "web:abcd1234", r: "w_abcd1234", u: "u1", name: "BabyMilo", ign: "BabyMilo", m: 0, exp: Date.now() + 60_000 },
      "test-token"
    );
    for (const bad of [{ x: "abc", y: 0.5 }, { x: 0.5, y: null }, { x: Number.NaN, y: 0.5 }, { y: 0.5 }]) {
      const res = await webAction(env, { action: "edit_spots", spots: [{ label: "Top", ...bad }] }, { Authorization: `Bearer ${session}` });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid spot coordinates.");
    }
    expect((await state()).spots).toHaveLength(2);
  });

  it("passes Leader from the dropdown or a typed IGN modal", async () => {
    const { press, send, state, env } = await setup();
    expect((await press("leadsel", ["__type_ign__"], "u2")).data.content).toContain("Only the current Leader");
    const modal = await press("leadsel", ["__type_ign__"]);
    expect(modal.type).toBe(9);
    expect(JSON.stringify(modal.data)).toContain("mq:w_abcd1234:pass_ign_modal");
    const submit = (ign: string, userId?: string) =>
      send(
        5,
        {
          custom_id: "mq:w_abcd1234:pass_ign_modal",
          components: [{ type: 1, components: [{ type: 4, custom_id: "ign", value: ign }] }]
        },
        userId
      );
    expect((await submit("x y")).data.content).toContain("2–13");
    expect((await submit("Zed", "u2")).data.content).toContain("Only the current Leader");
    expect((await submit("Nobody")).data.content).toContain('"Nobody" was not found in Windia');
    expect((await submit("Zed")).data.content).toContain("Leadership passed to **Zed**");
    expect((await state()).leaderId).toBe("ign_zed");

    // The member whose linked IGN matches is recognised as Leader on Discord
    await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "u3", ign: "Zed", world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", updatedAt: 1 })
    });
    const settings = await press("manage", undefined, "u3");
    expect(settings.data.content).toContain("Map Settings —");
    expect((await press("leadsel", [(await state()).publicAliases!["u2"]!], "u3")).data.content).toContain(
      "Leadership passed to **Aimie**"
    );
    expect((await state()).leaderId).toBe("u2");
  });

  it("rejects stale ETA buttons and selectors without touching the new occupant", async () => {
    const { press, state, command } = await setup();
    const me = (await state()).publicAliases!["u1"]!;
    const alias = (await state()).publicAliases!["u2"]!;
    // u2 replaces u1 on Top after the panel was rendered
    await press(`mp_seat:${alias}`, ["0"]);
    await command({ type: "set_eta", interactionId: "e1", roomId: "w_abcd1234", spotIndex: 0, minutes: 60, actorId: "u2" });
    const before = (await state()).spots[0]!.leavingAt;

    const stale = await press(`eta_set:0_15_${me}`);
    expect(stale.data.content).toContain("no longer on that spot");
    expect((await state()).spots[0]?.leavingAt).toBe(before);

    // u1 is waitlisted now, so their Manage Players selector is stale too
    const gone = await press(`mp_eta:${me}`, ["15"]);
    expect(gone.data.content).toContain("no longer seated");
    expect((await state()).spots[0]?.leavingAt).toBe(before);

    // The selector follows its player to a new spot
    await press(`mp_seat:${alias}`, ["1"]);
    await press(`mp_eta:${alias}`, ["15"]);
    expect((await state()).spots[0]?.leavingAt).toBeNull();
    expect((await state()).spots[1]?.leavingAt).toBeLessThan(before!);
  });

  it("sets and clears a leaving ETA from the board panel and Manage Players", async () => {
    const { press, state } = await setup();
    expect((await press("eta_menu", undefined, "u2")).data.content).toContain("Only seated players");
    const own = await press("eta_menu");
    expect(own.type).toBe(4);
    expect(own.data.content).toContain("Leaving in~ — Spot 1 · Top");

    const me = (await state()).publicAliases!["u1"]!;
    expect(JSON.stringify(own.data.components)).toContain(`eta_set:0_30_${me}`);
    const set = await press(`eta_set:0_30_${me}`);
    expect(set.type).toBe(7);
    expect(set.data.content).toContain("Set leave time for **Top** (**BabyMilo**)");
    expect((await state()).spots[0]?.leavingAt).toBeGreaterThan(Date.now());
    expect((await press(`eta_set:0_0_${me}`, undefined, "u2")).data.content).toContain("Only the seated player");

    const alias = (await state()).publicAliases!["u2"]!;
    expect((await press(`mp_eta:${alias}`, ["15"])).data.content).toContain("no longer seated");
    await press(`mp_seat:${alias}`, ["1"]);
    expect((await press("eta_pick", ["1"])).data.content).toContain("Spot 2 · Mid");
    const managed = await press(`mp_eta:${alias}`, ["90"]);
    expect(managed.type).toBe(7);
    expect(managed.data.content).toContain("Set leave time for **Mid** (**Aimie**)");
    expect((await press(`mp_eta:${alias}`, ["0"], "u2")).data.content).toContain("Only the current Leader");
    await press(`mp_eta:${alias}`, ["0"]);
    expect((await state()).spots[1]?.leavingAt).toBeNull();
  });

  it("opens Manage Players on an empty room and still serves the legacy + Add button", async () => {
    const { press, state } = await setup();
    await press(`mp_remove:${(await state()).publicAliases!["u2"]!}`);
    await press(`mp_remove:${(await state()).publicAliases!["u1"]!}`);
    const panel = await press("manage_players");
    expect(panel.type).toBe(4);
    expect(panel.data.content).toContain("No players in this room or waitlist yet.");
    expect(JSON.stringify(panel.data.components)).toContain("mq:w_abcd1234:addign");
    const modal = (await press("addign")) as unknown as { type: number; data: { custom_id: string } };
    expect(modal.type).toBe(9);
    expect(modal.data.custom_id).toBe("mq:w_abcd1234:addign_modal");
  });

  it("runs pick, queue, seat, step off, pass leader and remove from one panel", async () => {
    const { press, state, command } = await setup();
    expect((await press("manage_players", undefined, "u2")).data.content).toContain("Only the current Leader");
    const list = await press("manage_players");
    expect(JSON.stringify(list.data.components)).toContain("mq:w_abcd1234:mp_pick");
    const alias = (await state()).publicAliases!["u2"]!;
    const panel = await press("mp_pick", [alias]);
    expect(panel.type).toBe(7);
    expect(panel.data.content).toContain("Manage **Aimie**");

    const seated = await press(`mp_seat:${alias}`, ["0"]);
    expect(seated.type).toBe(7);
    expect((await state()).spots[0]?.occupant?.id).toBe("u2");
    expect((await state()).queue).toEqual([]);
    expect((await state()).leaderId).toBe("u1");
    await press(`mp_queue:${alias}`, ["1"]);
    expect((await state()).queue.find((q) => q.user.id === "u2")?.preferredSpots).toEqual([1]);
    await press(`mp_seat:${alias}`, ["1"]);
    await press(`mp_off:${alias}`);
    expect((await state()).spots[1]?.occupant).toBeNull();
    const removed = await press(`mp_remove:${alias}`);
    expect((await state()).queue).toEqual([]);
    expect(JSON.stringify(removed.data.components)).toContain("mq:w_abcd1234:addign");
    expect((await press("mp_back")).type).toBe(7);

    expect((await press("step_down_leader")).data.content).toContain("stepped down");
    expect((await state()).leaderId).toBeNull();
    // u1 was replaced out of the party; rejoining a leaderless room restores the role
    await command({ type: "join", interactionId: "j2", roomId: "w_abcd1234", actor: { id: "u1", name: "BabyMilo", ign: "BabyMilo", avatar: null } });
    expect((await state()).leaderId).toBe("u1");
  });

  it("parses + Add spot input into seating or a specific queue", async () => {
    const { add, state } = await setup();
    const entry = async (ign: string) =>
      (await state()).queue.find((q) => q.user.ign === ign);
    await add("GuestA", "q1");
    expect((await entry("GuestA"))?.preferredSpots).toEqual([0]);
    await add("GuestB", "queue 2");
    expect((await entry("GuestB"))?.preferredSpots).toEqual([1]);
    await add("GuestC", "any");
    expect((await entry("GuestC"))?.preferredSpots).toBeUndefined();
    await add("GuestD", "q mid");
    expect((await entry("GuestD"))?.preferredSpots).toEqual([1]);
    const taken = await add("GuestE", "top");
    expect(taken.data.content).toContain("is taken, so they're queued for it");
    expect((await entry("GuestE"))?.preferredSpots).toEqual([0]);
    await add("GuestF", "2");
    expect((await state()).spots[1]?.occupant?.ign).toBe("GuestF");
    expect((await add("GuestG", "q9")).data.content).toContain("Unknown spot");
  });

  it("navigates Party Tools hub sub-panels and exposes Leaving in~ to seated non-leaders", async () => {
    const { press, state } = await setup();
    await press(`mp_remove:${(await state()).publicAliases!["u1"]!}`);

    // Leader opens Party Tools hub (4 buttons)
    const rid = (await state()).roomId;
    const hub = await press("leader_tools", undefined, "u1");
    expect(hub.type).toBe(4);
    expect(hub.data.content).toContain("Party Tools —");
    const hubJson = JSON.stringify(hub.data.components);
    for (const id of ["addign", "cover_menu", "lt_eta", "lt_manage"]) {
      expect(hubJson).toContain(`mq:${rid}:${id}`);
    }

    // Empty-room Leaving in~ keeps the Party Tools buttons with the notice above
    const emptyEta = await press("lt_eta", undefined, "u1");
    expect(emptyEta.type).toBe(7);
    expect(emptyEta.data.content).toContain("No one is seated");
    expect(JSON.stringify(emptyEta.data.components)).toContain(`mq:${rid}:lt_manage`);

    // Move Players and Map Settings navigate in-place and include ← Party Tools
    const players = await press("lt_players", undefined, "u1");
    expect(players.type).toBe(7);
    expect(players.data.content).toContain("Move Players —");
    expect(JSON.stringify(players.data.components)).toContain(`mq:${rid}:lt_back`);

    const settings = await press("lt_manage", undefined, "u1");
    expect(settings.type).toBe(7);
    expect(settings.data.content).toContain("Map Settings —");
    expect(JSON.stringify(settings.data.components)).toContain(`mq:${rid}:lt_back`);

    const back = await press("lt_back", undefined, "u1");
    expect(back.type).toBe(7);
    expect(back.data.content).toContain("Party Tools —");

    // Seat u2, then verify non-leader clicking Party Tools gets both Request Leadership and Leaving in~
    const u2Alias = (await state()).publicAliases!["u2"]!;
    await press(`mp_seat:${u2Alias}`, ["0"], "u1");

    const leaderEta = await press("lt_eta", undefined, "u1");
    expect(leaderEta.type).toBe(7);
    expect(leaderEta.data.content).toContain("Leaving in~ — Spot 1");
    expect(JSON.stringify(leaderEta.data.components)).toContain(`mq:${rid}:lt_back`);

    const nonLeader = await press("leader_tools", undefined, "u2");
    expect(nonLeader.type).toBe(4);
    expect(JSON.stringify(nonLeader.data.components)).toContain("Enter Manager Code");
    expect(JSON.stringify(nonLeader.data.components)).toContain(`mq:${rid}:claim_leader`);
    expect(JSON.stringify(nonLeader.data.components)).toContain(`mq:${rid}:eta_set:0_45_`);

    const ownEta = await press("lt_eta", undefined, "u2");
    expect(ownEta.type).toBe(7);
    expect(ownEta.data.content).toContain("Leaving in~ — Spot 1");
    expect(JSON.stringify(ownEta.data.components)).not.toContain(`mq:${rid}:lt_back`);
  });
});

describe("panel buttons when the room read fails", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks an unlinked user for an IGN and reports the error to a linked one", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const env = {
      DISCORD_PUBLIC_KEY: bytesToHex(new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)),
      DISCORD_BOT_TOKEN: "secret",
      DISCORD_APPLICATION_ID: "app1"
    } as unknown as Env;
    const rooms = createRoomNamespace(env);
    env.MAP_ROOMS = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (url: string, init?: RequestInit) => {
          if (new URL(url).pathname === "/state") throw new Error("room unreachable");
          return rooms.get(name as never).fetch(url, init);
        }
      })
    } as unknown as DurableObjectNamespace;
    await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile", {
      method: "PUT",
      body: JSON.stringify({ userId: "42", ign: "Alpha", world: "Windia", job: null, level: null, photoUrl: "https://classicrank.com/photos/1.png", verified: false, updatedAt: 1 })
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const press = async (userId: string, customId: string) => {
      const res = await worker.fetch(
        await signedRequest(kp, {
          id: `${userId}-${customId}`, type: 3, token: "t", guild_id: "g1", channel_id: "c1",
          member: { user: { id: userId, username: userId }, permissions: "0" },
          data: { custom_id: customId }
        }),
        env
      );
      return ((await res.json()) as { data: { content: string } }).data.content;
    };
    for (const customId of [buildCustomId("room77", "manage"), buildCustomId("room77", "eta_set", "0_5_42")]) {
      expect(await press("7", customId)).toContain("IGN");
      expect(logged).not.toHaveBeenCalled();
      expect(await press("42", customId)).toContain("Something went wrong");
      expect(logged).toHaveBeenCalledTimes(1);
      logged.mockClear();
    }
  });
});
