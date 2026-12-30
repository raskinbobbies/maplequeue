import { clearClassicRankCache } from "../src/classicrank.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isVerifiedOwner,
  signVerifiedIgnToken,
  signVerifyHandoffToken,
  verifyVerifyHandoffToken,
  HANDOFF_TOKEN_TTL_MS,
  verifyVerifiedIgnToken
} from "../src/verify.ts";
import { signEditorToken, verifyEditorToken } from "../src/editor.ts";
import worker from "../src/index.ts";
import { signVerifyCheckToken, signWebToken, verifyVerifyCheckToken, verifyWebToken } from "../src/web-api.ts";
import { createRoom } from "../src/state.ts";
import type { Env, RoomState } from "../src/types.ts";

import { createRoomNamespace } from "./shims/sqlite-state.ts";

describe("IGN verification & HMAC tokens", () => {
  it("round-trips all HMAC token types, rejects tampering, and prevents cross-type validation", async () => {
    const exp = Date.now() + 60_000;
    const secret = "secret-1";

    const verifiedTok = await signVerifiedIgnToken(
      { ign: "RaskinRobbi", world: "Windia", ownerId: "web:owner1", verifiedAt: 1000, exp },
      secret
    );
    expect((await verifyVerifiedIgnToken(verifiedTok, secret))?.ign).toBe("RaskinRobbi");
    expect(await verifyVerifiedIgnToken(verifiedTok + "x", secret)).toBeNull();
    expect(await verifyVerifiedIgnToken(verifiedTok, "wrong-secret")).toBeNull();

    const handoffTok = await signVerifyHandoffToken(
      { d: "12345", ign: "RaskinRobbi", w: "Windia", exp },
      secret
    );
    expect(handoffTok.startsWith("mlh1.")).toBe(true);
    expect((await verifyVerifyHandoffToken(handoffTok, secret))?.d).toBe("12345");
    expect(await verifyVerifyHandoffToken(verifiedTok, secret)).toBeNull();
    expect(await verifyVerifiedIgnToken(handoffTok, secret)).toBeNull();

    const editorTok = await signEditorToken(
      { g: "g1", c: "c1", r: "r1", u: "u1", m: 1, exp },
      secret
    );
    expect((await verifyEditorToken(editorTok, secret))?.r).toBe("r1");
    expect(await verifyEditorToken(editorTok + "x", secret)).toBeNull();
    expect(await verifyWebToken(editorTok, secret)).toBeNull();

    const webTok = await signWebToken(
      { code: "abc123", doName: "web:abc123", r: "w_abc123", u: "web_1", name: "Lead", ign: "Lead", level: 61, v: 1, m: 0, exp },
      secret,
      true
    );
    const verifiedWeb = await verifyWebToken(webTok, secret);
    expect(verifiedWeb?.level).toBe(61);
    expect(await verifyVerifyCheckToken(webTok, secret)).toBeNull();

    const checkTok = await signVerifyCheckToken(
      { ref: "mlchk_1", ownerId: "web:owner1", ign: "RaskinRobbi", world: "Windia", exp },
      secret
    );
    expect((await verifyVerifyCheckToken(checkTok, secret))?.ref).toBe("mlchk_1");
    expect(await verifyWebToken(checkTok, secret)).toBeNull();

    // Non-string runtime inputs and malformed/unauthenticated tokens return null without throwing
    expect(await verifyVerifiedIgnToken(123 as unknown as string, secret)).toBeNull();
    expect(await verifyEditorToken({} as unknown as string, secret)).toBeNull();
    expect(await verifyWebToken("!!!not-base64!!!." + "A".repeat(43), secret)).toBeNull();

    // Fixed wire-format vectors pin domain separation, prefixes, and compact encoding against accidental drift
    const fixedSecret = "fixed-secret";
    const fixedExp = 4102444800000;
    const expectedVectors = {
      verified: "eyJpZ24iOiJIZXJvIiwid29ybGQiOiJXaW5kaWEiLCJvd25lcklkIjoid2ViOm8xIiwidmVyaWZpZWRBdCI6MTAwMCwiZXhwIjo0MTAyNDQ0ODAwMDAwfQ.oHmEeA446JvG3w2iX1-7jE9uv1slCaP0Tws-eMn-_G8",
      handoff: "mlh1.eyJkIjoiNDIiLCJpZ24iOiJIZXJvIiwidyI6IldpbmRpYSIsImV4cCI6NDEwMjQ0NDgwMDAwMH0.n0Wwb_JTyUn9l2C0XchqfEfH07cEKiKRcKv2vEP4BYs",
      editor: "eyJnIjoiZzEiLCJjIjoiYzEiLCJyIjoicjEiLCJ1IjoidTEiLCJtIjoxLCJleHAiOjQxMDI0NDQ4MDAwMDB9.hUqbXWX68y8g-Gv-0kHQw4o0-a_km6xGnpnP_QCfTTo",
      web: "eyJjb2RlIjoiYWJjMTIzIiwiZG9OYW1lIjoid2ViOmFiYzEyMyIsInIiOiJ3X2FiYzEyMyIsInUiOiJ3ZWJfMSIsIm5hbWUiOiJIZXJvIiwiaWduIjoiSGVybyIsInYiOjEsIm0iOjAsImV4cCI6NDEwMjQ0NDgwMDAwMH0.Y0Bg2v_hduziZGRxZVW61roPFWayFNwG2yy3uGM6hSk",
      webCompact: "WyJhYmMxMjMiLCJ3ZWI6YWJjMTIzIiwid19hYmMxMjMiLCJ3ZWJfMSIsbnVsbCwiSGVybyIsbnVsbCwxLDAsNDEwMjQ0NDgwMDAwMF0.B1DsYZnlJbUcrjZk0Sl-2humEdKnTrJdr54w4bK234I",
      check: "eyJyZWYiOiJtbGNoa18xIiwib3duZXJJZCI6IndlYjpvMSIsImlnbiI6Ikhlcm8iLCJ3b3JsZCI6IldpbmRpYSIsImV4cCI6NDEwMjQ0NDgwMDAwMH0.zNZaa7yY26MI3VBJhsP59iVqfOc3RC3RxxL34SvhcD4"
    };
    expect(
      await signVerifiedIgnToken({ ign: "Hero", world: "Windia", ownerId: "web:o1", verifiedAt: 1000, exp: fixedExp }, fixedSecret)
    ).toBe(expectedVectors.verified);
    expect(
      await signVerifyHandoffToken({ d: "42", ign: "Hero", w: "Windia", exp: fixedExp }, fixedSecret)
    ).toBe(expectedVectors.handoff);
    expect(
      await signEditorToken({ g: "g1", c: "c1", r: "r1", u: "u1", m: 1, exp: fixedExp }, fixedSecret)
    ).toBe(expectedVectors.editor);
    expect(
      await signWebToken({ code: "abc123", doName: "web:abc123", r: "w_abc123", u: "web_1", name: "Hero", ign: "Hero", v: 1, m: 0, exp: fixedExp }, fixedSecret, false)
    ).toBe(expectedVectors.web);
    expect(
      await signWebToken({ code: "abc123", doName: "web:abc123", r: "w_abc123", u: "web_1", name: "Hero", ign: "Hero", v: 1, m: 0, exp: fixedExp }, fixedSecret, true)
    ).toBe(expectedVectors.webCompact);
    expect(
      await signVerifyCheckToken({ ref: "mlchk_1", ownerId: "web:o1", ign: "Hero", world: "Windia", exp: fixedExp }, fixedSecret)
    ).toBe(expectedVectors.check);
  });

  it("enforces 1-to-1 IGN lock after Web whisper verification and attaches verified badge to owner", async () => {
    const rooms = new Map<string, RoomState>();
    const verifiedMap = new Map<string, { ign: string; world: string; ownerId: string; verifiedAt: number }>();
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
      CLASSICRANK_API_KEY: "cr-key",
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
    let checkRef = "";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url.endsWith("/api/v1/verify")) {
        checkRef = (JSON.parse(String(init?.body)) as { ref: string }).ref;
        return Response.json(
          { data: { status: "pending", code: "LOUNGE-ABC123", scanner: "Scanner", expires_in: 600 } },
          { status: 201 }
        );
      }
      if (url.endsWith("/api/v1/verify/LOUNGE-ABC123")) {
        return Response.json({
          data: {
            status: "verified",
            code: "LOUNGE-ABC123",
            name: "RaskinRobbi",
            world: "windia",
            ref: checkRef
          }
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const post = (path: string, body: Record<string, unknown>) =>
        worker.fetch(
          new Request(`https://queue.maplelounge.app/api/web/verify/${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
          }),
          env
        );
      const who = { ownerId: "web:realowner", ign: "RaskinRobbi", world: "Windia" };

      // 1. Start a whisper check
      const startRes = await post("start", who);
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { code: string; checkToken: string };
      expect(started.code).toBe("LOUNGE-ABC123");

      // 2. The retired screenshot endpoint answers with a clear upgrade message
      const oldRes = await post("submit", { ...who, imageDataUrl: "data:image/png;base64,AA==" });
      expect(oldRes.status).toBe(410);

      // Polling after the whisper returns a signed verifiedToken
      const subRes = await post("poll", { ...who, code: "LOUNGE-ABC123", checkToken: started.checkToken });
      expect(subRes.status).toBe(200);
      const subData = (await subRes.json()) as { status: string; verifiedToken: string };
      expect(subData.status).toBe("verified");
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
      expect(ownerData.state.leader?.verified).toBe(true);
      expect(ownerData.state.spots.every((s) => s.occupant === null)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("verified IGN co-ownership across Web and Discord", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearClassicRankCache();
  });

  const code = "LOUNGE-ABC123";
  type Reply = { content: string; components?: unknown[] };

  async function setup() {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const env = {
      DISCORD_PUBLIC_KEY: hex((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer),
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_APPLICATION_ID: "app1",
      CLASSICRANK_API_KEY: "cr-key"
    } as unknown as Env;
    env.MAP_ROOMS = createRoomNamespace(env);

    const state = {
      discordVerified: [] as unknown[],
      ref: "",
      name: "Alpha",
      whispered: false,
      portrait: true,
      failClaims: false
    };
    const commands: Array<{ type: string; actor?: { verified?: boolean } }> = [];
    const rooms = env.MAP_ROOMS;
    env.MAP_ROOMS = {
      idFromName: (n: string) => n,
      get: (n: string) => {
        const room = rooms.get(n as never);
        return {
          fetch: async (url: string, init?: RequestInit) => {
            if (url.endsWith("/command")) commands.push(JSON.parse(String(init?.body)));
            if (state.failClaims && init?.method === "PUT" && url.endsWith("/verified-ign")) {
              return Response.json({ ok: false, error: "Claim failed." }, { status: 500 });
            }
            return room.fetch(url, init);
          }
        };
      }
    } as unknown as DurableObjectNamespace;
    const edits: Reply[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/webhooks/")) {
        edits.push(JSON.parse(String(init?.body)) as Reply);
        return Response.json({ id: "m1" });
      }
      if (url.includes("/api/v1/characters/")) {
        const name = url.includes("/characters/Beta") ? "Beta" : "Alpha";
        const photo = state.portrait ? "https://classicrank.com/photos/1.png" : null;
        return Response.json({ data: { world: "windia", name, photo } });
      }
      if (url.includes("/verify/discord/")) return Response.json({ data: state.discordVerified });
      if (url.endsWith("/verify")) state.ref = (JSON.parse(String(init?.body)) as { ref: string }).ref;
      return Response.json({
        data: {
          status: state.whispered ? "verified" : "pending",
          code,
          name: state.name,
          world: "windia",
          ref: state.ref,
          scanner: "Scanner"
        }
      });
    }) as unknown as typeof fetch;

    const bg: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => bg.push(p) } as unknown as ExecutionContext;
    const send = async (type: number, data: unknown) => {
      const body = JSON.stringify({
        id: `i${Math.random()}`,
        type,
        token: "tok",
        guild_id: "g1",
        channel_id: "c1",
        member: { user: { id: "42", username: "Tester" }, permissions: "0" },
        data
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(timestamp + body));
      await worker.fetch(
        new Request("https://queue.maplelounge.app/interactions", {
          method: "POST",
          headers: { "X-Signature-Ed25519": hex(signature), "X-Signature-Timestamp": timestamp },
          body
        }),
        env,
        ctx
      );
      await Promise.all(bg.splice(0));
      return edits.at(-1)!;
    };
    const slash = (name: string, options: unknown[] = []) =>
      send(2, { name: "map", options: [{ name, type: 1, options }] });
    const link = () => slash("ign", [{ name: "name", type: 3, value: "Alpha" }]);
    const modal = () =>
      send(5, {
        custom_id: "mq:launcher:ign_modal",
        components: [
          { type: 1, components: [{ type: 4, custom_id: "ign", value: "Alpha" }] },
          { type: 1, components: [{ type: 4, custom_id: "world", value: "Windia" }] }
        ]
      });
    const press = (custom_id: string, values?: string[]) => send(3, { custom_id, values });
    const openQueue = async () => {
      const room = env.MAP_ROOMS.get("web:abcd1234" as never);
      await room.fetch("https://room.internal/command", { method: "POST", body: JSON.stringify({
        type: "open_web", interactionId: "open", roomId: "w_abcd1234", webCode: "abcd1234",
        mapSlug: "custom", mapName: "Map", shortName: "Map", ch: 1, world: "Windia",
        spots: [{ label: "Top", x: .2, y: .2 }, { label: "Bot", x: .3, y: .7 }],
        creator: { id: "u1", name: "Lead", ign: "Lead", avatar: null }
      }) });
    };

    const web = async (path: string, body: unknown) => {
      const res = await worker.fetch(
        new Request(`https://queue.maplelounge.app/api/web/verify/${path}`, {
          method: "POST",
          body: JSON.stringify(body)
        }),
        env
      );
      return (await res.json()) as Record<string, string>;
    };
    /** Verify Alpha on the web by whisper and return the signed pass. */
    const webVerify = async (ownerId: string) => {
      const who = { ownerId, ign: "Alpha", world: "Windia" };
      state.whispered = false;
      const started = await web("start", who);
      expect(started.status).toBe("pending");
      state.whispered = true;
      const done = await web("poll", { ...who, code, checkToken: started.checkToken });
      state.whispered = false;
      expect(done.status).toBe("verified");
      return done.verifiedToken!;
    };
    const directory = () => env.MAP_ROOMS.get("global:web_directory" as never);
    const owners = async (ign = "alpha") => {
      const res = await directory().fetch(`https://room.internal/verified-ign?ign=${ign}&world=Windia`);
      const data = (await res.json()) as { record: { ownerIds: string[] } | null };
      return data.record?.ownerIds.sort() ?? [];
    };
    const profile = async () => {
      const res = await env.MAP_ROOMS.get("g1:profiles" as never).fetch("https://room.internal/profile?userId=42");
      return ((await res.json()) as { profile: { verified?: boolean } | null }).profile;
    };
    return { env, state, commands, directory, slash, link, modal, press, send, openQueue, web, webVerify, owners, profile };
  }

  it("auto-verifies Discord on a web-verified IGN, and each side releases independently", async () => {
    const { state, link, slash, web, webVerify, owners, profile } = await setup();
    const token = await webVerify("web:first");
    state.discordVerified = [{ name: "Alpha", world: "windia" }];
    expect((await link()).content).toContain("✓ Auto-verified via ClassicRank!");
    expect((await profile())?.verified).toBe(true);
    expect(await owners()).toEqual(["discord:42", "web:first"]);

    await web("release", { verifiedToken: token });
    expect(await owners()).toEqual(["discord:42"]);
    await webVerify("web:first");
    await slash("deletedata");
    expect(await owners()).toEqual(["web:first"]);
  });

  it("lets a second browser verify a Discord-verified IGN, while strangers stay blocked", async () => {
    const { env, state, link, webVerify, owners } = await setup();
    state.discordVerified = [{ name: "Alpha", world: "windia" }];
    await link();
    const token = await webVerify("web:second");
    expect(await owners()).toEqual(["discord:42", "web:second"]);
    const status = await worker.fetch(
      new Request("https://queue.maplelounge.app/api/web/verify/status?ign=Alpha&world=Windia", {
        headers: { Authorization: `Bearer ${token}` }
      }),
      env
    );
    expect(await status.json()).toMatchObject({ verified: true, ownedByCaller: true });

    const open = async (verifiedToken?: string) =>
      (
        await worker.fetch(
          new Request("https://queue.maplelounge.app/api/web/rooms", {
            method: "POST",
            body: JSON.stringify({
              mapSlug: "rotting2",
              ch: 1,
              world: "Windia",
              creator: { id: "web_xx", ign: "Alpha", verifiedToken }
            })
          }),
          env
        )
      ).status;
    expect(await open()).toBe(403);
    expect(await open(token)).toBe(201);
  });

  it.each(["slash", "modal"] as const)(
    "offers Verify & Link from %s, then links through the whisper check",
    async (via) => {
      const { link, modal, press, webVerify, owners, profile, state } = await setup();
      await webVerify("web:first");

      const blocked = await (via === "slash" ? link() : modal());
      expect(blocked.content).toContain("✓ Verified");
      expect(JSON.stringify(blocked.components)).toContain("mq:verify:claim:w_Alpha");
      expect(await profile()).toBeNull();

      const pending = await press("mq:verify:claim:w_Alpha");
      expect(JSON.stringify(pending.components)).toContain(`mq:verify:check:${code}`);
      expect((await press(`mq:verify:swap:${code}`)).content).toContain("in-game whisper");
      expect(await profile()).toBeNull();

      state.whispered = true;
      expect((await press(`mq:verify:check:${code}`)).content).toContain("Verified Alpha (Windia)");
      expect((await profile())?.verified).toBe(true);
      expect(await owners()).toEqual(["discord:42", "web:first"]);
    }
  );

  it("links and joins only the selected platform from the first-time modal", async () => {
    const { send, openQueue, commands } = await setup();
    await openQueue();
    const reply = await send(5, { custom_id: "mq:launcher:ign_modal:w_abcd1234", components: [
      { type: 18, component: { type: 4, custom_id: "ign", value: "Alpha" } },
      { type: 18, component: { type: 3, custom_id: "platforms", values: ["1"] } }
    ] });
    expect(commands.find(cmd => cmd.type === "join")).toMatchObject({ preferredSpots: [1], actor: { ign: "Alpha" } });
    expect(JSON.stringify(reply.components)).toContain("qtrain");
    expect(JSON.stringify(reply.components)).toContain("qpref");
  });

  it("drops the verified badge from a displaced Discord owner", async () => {
    const { state, link, press, directory, commands, openQueue } = await setup();
    await openQueue();
    state.discordVerified = [{ name: "Alpha", world: "windia" }];
    await link();
    const joinedVerified = async () => {
      await press("mq:w_abcd1234:join_pick", ["any"]);
      const joined = commands.filter(c => c.type === "join").at(-1)!;
      await press("mq:w_abcd1234:leave");
      return joined.actor?.verified;
    };
    expect(await joinedVerified()).toBe(true);
    await directory().fetch("https://room.internal/verified-ign", {
      method: "PUT",
      body: JSON.stringify({ ign: "Alpha", world: "Windia", ownerId: "discord:7" })
    });
    expect(await joinedVerified()).toBeUndefined();
  });

  it("keeps the old IGN owned when the new claim fails", async () => {
    const { state, link, press, owners } = await setup();
    state.discordVerified = [{ name: "Alpha", world: "windia" }];
    await link();
    state.name = "Beta";
    await press("mq:verify:claim:w_Beta");
    state.whispered = true;
    state.failClaims = true;
    expect((await press(`mq:verify:check:${code}`)).content).toBe("Claim failed.");
    expect(await owners()).toEqual(["discord:42"]);

    state.failClaims = false;
    await press(`mq:verify:check:${code}`);
    expect(await owners("beta")).toEqual(["discord:42"]);
    expect(await owners()).toEqual([]);
  });

  it("stores a whispered proof even when ClassicRank has no portrait", async () => {
    const { state, press, owners, profile } = await setup();
    await press("mq:verify:claim:w_Alpha");
    state.whispered = true;
    state.portrait = false;
    const reply = await press(`mq:verify:check:${code}`);
    expect(reply.content).toContain("now **✓ Verified** to your Discord account");
    expect(reply.content).toContain("/map ign");
    expect(await owners()).toEqual(["discord:42"]);
    expect(await profile()).toBeNull();
  });

  it("treats any listed owner as an owner and falls back to ownerId", () => {
    const rec = { ign: "Alpha", world: "Windia" as const, ownerId: "web:b", ownerIds: ["web:b", "discord:1"], verifiedAt: 0 };
    expect(isVerifiedOwner(rec, "discord:1")).toBe(true);
    expect(isVerifiedOwner(rec, "discord:2")).toBe(false);
    expect(isVerifiedOwner({ ...rec, ownerIds: undefined as never }, "web:b")).toBe(true);
    expect(isVerifiedOwner(null, "web:b")).toBe(false);
  });
});

describe("web handoff token", () => {
  const secret = "test-token";
  const now = 1_798_264_000_000;
  const payload = { d: "123456789012345678", ign: "Alpha", w: "Windia" as const, exp: now + HANDOFF_TOKEN_TTL_MS };

  it("round-trips, expires after 5 minutes and rejects tampering", async () => {
    const token = await signVerifyHandoffToken(payload, secret);
    expect(token.startsWith("mlh1.")).toBe(true);
    expect(await verifyVerifyHandoffToken(token, secret, now)).toEqual(payload);
    expect(await verifyVerifyHandoffToken(token, secret, payload.exp + 1)).toBeNull();
    expect(await verifyVerifyHandoffToken(token, "other", now)).toBeNull();
    const [prefix, body, sig] = token.split(".") as [string, string, string];
    const forged = btoa(JSON.stringify({ ...payload, ign: "Beta" })).replace(/=+$/, "");
    expect(await verifyVerifyHandoffToken(`${prefix}.${forged}.${sig}`, secret, now)).toBeNull();
    expect(await verifyVerifyHandoffToken(`${body}.${sig}`, secret, now)).toBeNull();
  });

  it("never substitutes for, or accepts, another token type", async () => {
    const { exp } = payload;
    const pass = await signVerifiedIgnToken(
      { ign: "Alpha", world: "Windia", ownerId: "web:abcd", verifiedAt: now, exp },
      secret
    );
    const check = await signVerifyCheckToken({ ref: "r", ownerId: "web:abcd", ign: "Alpha", world: "Windia", exp }, secret);
    const room = await signWebToken({ code: "c", doName: "d", r: "r", u: "u", name: "n", m: 0, exp }, secret);
    for (const other of [pass, check, room]) {
      expect(await verifyVerifyHandoffToken(other, secret, now)).toBeNull();
      expect(await verifyVerifyHandoffToken(`mlh1.${other}`, secret, now)).toBeNull();
    }
    const handoff = await signVerifyHandoffToken(payload, secret);
    for (const candidate of [handoff, handoff.slice("mlh1.".length)]) {
      expect(await verifyVerifiedIgnToken(candidate, secret, now)).toBeNull();
      expect(await verifyVerifyCheckToken(candidate, secret, now)).toBeNull();
      expect(await verifyWebToken(candidate, secret, now)).toBeNull();
    }
  });
});
