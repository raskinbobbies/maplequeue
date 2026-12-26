import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearClassicRankCache,
  isAllowedClassicRankEmblemUrl,
  isAllowedClassicRankPhotoUrl,
  lookupClassicRankCharacter,
  lookupClassicRankCharactersBatch,
  lookupClassicRankGuild
} from "../src/classicrank.ts";

describe("classicrank character lookup and URL guards", () => {
  it("whitelists only ClassicRank static photo PNG URLs", () => {
    expect(
      isAllowedClassicRankPhotoUrl("https://classicrank.com/photos/10171.png?v=2026-12-21%2015%3A38%3A52")
    ).toBe(true);
    expect(isAllowedClassicRankPhotoUrl("https://classicrank.com/photos/10171.png")).toBe(true);
    expect(isAllowedClassicRankPhotoUrl("https://evil.example/photos/10171.png")).toBe(false);
    expect(isAllowedClassicRankPhotoUrl("https://classicrank.com/photos/../../etc/passwd")).toBe(false);
    expect(isAllowedClassicRankPhotoUrl("http://classicrank.com/photos/10171.png")).toBe(false);
  });

  it("resolves character metadata and static PNG URL via redirect, with 429 fallback and SSRF check", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/characters/Asianeu?world=windia")) {
        return Response.json({
          data: {
            world: "windia",
            name: "Asianeu",
            level: 94,
            job: "Hunter",
            photo: "https://classicrank.com/api/avatar/windia/Asianeu?v=2026-12-21"
          }
        });
      }
      if (url.includes("/api/avatar/windia/Asianeu")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://classicrank.com/photos/10171.png?v=2026-12-21" }
        });
      }
      if (url.includes("/api/v1/characters/RateLimited?world=zenith")) {
        return new Response("too many", { status: 429 });
      }
      if (url.includes("/api/avatar/zenith/RateLimited")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://classicrank.com/photos/20202.png" }
        });
      }
      if (url.includes("/api/v1/characters/EvilRedirect?world=windia")) {
        return Response.json({
          data: {
            world: "windia",
            name: "EvilRedirect",
            photo: "https://classicrank.com/api/avatar/windia/EvilRedirect"
          }
        });
      }
      if (url.includes("/api/avatar/windia/EvilRedirect")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/pwn.png" }
        });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const ok = await lookupClassicRankCharacter("Asianeu", "Windia", mockFetch);
    expect(ok).toEqual({
      ok: true,
      character: {
        ign: "Asianeu",
        world: "Windia",
        level: 94,
        job: "Hunter",
        photoUrl: "https://classicrank.com/photos/10171.png?v=2026-12-21"
      }
    });

    // Respects 429 rate limits without bypassing to another endpoint
    const rateLimited = await lookupClassicRankCharacter("RateLimited", "Zenith", mockFetch);
    expect(rateLimited).toEqual({
      ok: false,
      reason: "rate_limited"
    });

    // Drop the 429 cooldown so later lookups reach the mock again
    clearClassicRankCache();

    // Rejects off-origin redirect target
    expect(await lookupClassicRankCharacter("EvilRedirect", "Windia", mockFetch)).toEqual({
      ok: false,
      reason: "no_photo"
    });

    // Rejects invalid IGN without calling network
    expect(await lookupClassicRankCharacter("bad ign!", "Windia", mockFetch)).toEqual({
      ok: false,
      reason: "invalid_ign"
    });

    // Handles 404 cleanly
    expect(await lookupClassicRankCharacter("MissingChar", "Windia", mockFetch)).toEqual({
      ok: false,
      reason: "not_found"
    });
  });
});

describe("classicrank guild info, batch and roster", () => {
  beforeEach(() => clearClassicRankCache());

  const EMBLEM = "https://classicrank.com/assets/guildmarks/mark/1002@3.png";
  const headerOf = (init: RequestInit | undefined, name: string) => new Headers(init?.headers).get(name);

  it("allowlists only ClassicRank guildmark PNGs", () => {
    expect(isAllowedClassicRankEmblemUrl(EMBLEM)).toBe(true);
    for (const bad of [
      "https://evil.example/assets/guildmarks/a.png",
      "https://classicrank.com.evil.example/assets/guildmarks/a.png",
      "http://classicrank.com/assets/guildmarks/a.png",
      "https://classicrank.com/photos/1.png",
      "https://classicrank.com/assets/guildmarks/../../x.png",
      "https://classicrank.com/assets/guildmarks/./a.png",
      "https://classicrank.com/assets/guildmarks//a.png",
      "https://classicrank.com/assets/guildmarks/a.png?x=1",
      "https://classicrank.com/assets/guildmarks/a.svg",
      null
    ]) {
      expect(isAllowedClassicRankEmblemUrl(bad)).toBe(false);
    }
  });

  it("sends a Bearer token only when the key is set and sanitizes the single character guild", async () => {
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        data: {
          name: "Asianeu",
          world: "windia",
          photo: "https://classicrank.com/photos/1.png",
          guild: { name: "Delulu", id: 7, emblem: "https://evil.example/a.png" }
        }
      })
    );
    const res = await lookupClassicRankCharacter("Asianeu", "Windia", mockFetch as typeof fetch, " secret ");
    expect(res.ok && res.character.guild).toEqual({ name: "Delulu", id: 7, emblem: null });
    expect(headerOf(mockFetch.mock.calls[0]![1], "Authorization")).toBe("Bearer secret");
    expect(headerOf(mockFetch.mock.calls[0]![1], "X-API-Key")).toBeNull();

    await lookupClassicRankCharacter("Asianeu", "Windia", mockFetch as typeof fetch);
    expect(headerOf(mockFetch.mock.calls[1]![1], "Authorization")).toBeNull();
  });

  it("batches with dedupe, a 40-name cap, caching and no 429 retry", async () => {
    const requested: string[][] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const names = new URL(String(input)).searchParams.get("names")!.split(",");
      requested.push(names);
      return Response.json({
        data: names
          .filter((n) => n !== "Ghost")
          .map((name) => ({ name, verified: true, guild: { name: "Delulu", id: 7, emblem: EMBLEM } }))
      });
    }) as unknown as typeof fetch;
    const run = (names: string[]) => lookupClassicRankCharactersBatch(names, "Windia", "k", mockFetch);

    const first = await run(["Alpha", "alpha", "bad name!", "Ghost"]);
    expect(requested[0]).toEqual(["Alpha", "Ghost"]);
    expect(first.characters).toEqual([
      {
        ign: "Alpha",
        world: "Windia",
        level: null,
        job: null,
        photoUrl: null,
        verified: true,
        guild: { name: "Delulu", id: 7, emblem: EMBLEM }
      }
    ]);

    const second = await run(["ALPHA", "Ghost", "Bravo"]);
    expect(requested[1]).toEqual(["Bravo"]);
    expect(second.characters.map((c) => c.ign)).toEqual(["Alpha", "Bravo"]);

    await run(Array.from({ length: 50 }, (_, i) => `Name${i}`));
    expect(requested[2]).toHaveLength(40);

    const limited = vi.fn(async () => new Response("slow down", { status: 429 }));
    expect(
      await lookupClassicRankCharactersBatch(["Alpha", "Zulu"], "Windia", "k", limited as typeof fetch)
    ).toMatchObject({ ok: false, reason: "rate_limited", characters: [{ ign: "Alpha" }] });
    expect(limited).toHaveBeenCalledTimes(1);
  });

  it("rejects a mismatched character record", async () => {
    const decoy = vi.fn(async () =>
      Response.json({ data: { name: "Decoy", photo: "https://classicrank.com/photos/1.png" } })
    );
    expect(await lookupClassicRankCharacter("Asianeu", "Windia", decoy as typeof fetch)).toEqual({
      ok: false,
      reason: "not_found"
    });
  });

  it("only passes through ClassicRank guild page URLs", async () => {
    const urlFor = async (url: string) => {
      clearClassicRankCache();
      const mock = vi.fn(async () => Response.json({ data: { name: "Delulu", url } }));
      const res = await lookupClassicRankGuild("Delulu", "Windia", "k", mock as typeof fetch);
      return res.ok ? res.guild.url : "failed";
    };
    const good = "https://classicrank.com/guild/windia/Delulu";
    expect(await urlFor(good)).toBe(good);
    for (const bad of [
      "https://classicrank.com/logout?x=1",
      "https://classicrank.com/guild/windia/..",
      "https://classicrank.com/guild/windia/%2e%2E",
      "https://classicrank.com/guild/windia/a?x=1",
      "https://classicrank.com/guild/windia/a/b"
    ]) {
      expect(await urlFor(bad)).toBeNull();
    }
  });

  it("cools down after a 429 for the Retry-After period", async () => {
    vi.useFakeTimers();
    try {
      for (const header of ["60", () => new Date(Date.now() + 60_000).toUTCString()]) {
        clearClassicRankCache();
        const retryAfter = typeof header === "function" ? header() : header;
        const mock = vi.fn(
          async () => new Response("no", { status: 429, headers: { "Retry-After": retryAfter } })
        );
        const fetchImpl = mock as typeof fetch;
        const limited = { ok: false, reason: "rate_limited" };

        expect(await lookupClassicRankGuild("One", "Windia", "k", fetchImpl)).toEqual(limited);
        vi.advanceTimersByTime(50_000);
        expect(await lookupClassicRankGuild("Two", "Windia", "k", fetchImpl)).toEqual(limited);
        expect(await lookupClassicRankCharacter("Alpha", "Windia", fetchImpl, "k")).toEqual(limited);
        expect(await lookupClassicRankCharactersBatch(["Alpha"], "Windia", "k", fetchImpl)).toMatchObject(limited);
        expect(mock).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(11_000);
        await lookupClassicRankGuild("Two", "Windia", "k", fetchImpl);
        expect(mock).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not carry a failed lookup over to later calls, and caches the success", async () => {
    let fail = true;
    const mock = vi.fn(async (input: RequestInfo | URL) => {
      if (fail) throw new DOMException("aborted", "AbortError");
      const url = new URL(String(input));
      const character = { name: "Alpha", photo: "https://classicrank.com/photos/1.png" };
      if (url.pathname.includes("/guilds/")) return Response.json({ data: { name: "Delulu" } });
      return Response.json({ data: url.searchParams.has("names") ? [character] : character });
    });
    vi.stubGlobal("fetch", mock);
    try {
      // The single lookup only caches when it runs on the global fetch
      for (const run of [
        () => lookupClassicRankCharacter("Alpha", "Windia", fetch, "k"),
        () => lookupClassicRankGuild("Delulu", "Windia", "k"),
        () => lookupClassicRankCharactersBatch(["Alpha"], "Zenith", "k")
      ]) {
        mock.mockClear();
        fail = true;
        expect(await run()).toMatchObject({ ok: false, reason: "unavailable" });
        fail = false;
        expect(await run()).toMatchObject({ ok: true });
        expect(await run()).toMatchObject({ ok: true });
        expect(mock).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits guild from batch fields without a key", async () => {
    const mock = vi.fn(async (_url: RequestInfo | URL) => Response.json({ data: [] }));
    await lookupClassicRankCharactersBatch(["Alpha"], "Windia", "  ", mock as typeof fetch);
    expect(String(mock.mock.calls[0]![0])).toMatch(/fields=name,level,job,photo,verified$/);
  });

  it("looks up a guild roster, flags probablyLeft and caches", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/Missing")) return new Response("no", { status: 404 });
      return Response.json({
        data: {
          id: 7,
          name: "Delulu",
          emblem: { image: EMBLEM },
          members: 2,
          url: "https://evil.example/guild",
          roster: [
            { name: "Alpha", level: 30, job: "Bowman", role: "Master", guild_master: true },
            { name: "Bravo", probably_left: true }
          ]
        }
      });
    });
    const run = (name: string) => lookupClassicRankGuild(name, "Zenith", "k", mockFetch as typeof fetch);

    const res = await run(" Delulu ");
    expect(res).toEqual({
      ok: true,
      guild: {
        id: 7,
        name: "Delulu",
        world: "Zenith",
        emblem: EMBLEM,
        members: 2,
        url: null,
        roster: [
          { ign: "Alpha", level: 30, job: "Bowman", role: "Master", guildMaster: true, probablyLeft: false },
          { ign: "Bravo", level: null, job: null, role: null, guildMaster: false, probablyLeft: true }
        ]
      }
    });
    expect(await run("delulu")).toEqual(res);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    expect(await run("Missing")).toEqual({ ok: false, reason: "not_found" });
    for (const bad of ["", "a/b", "..", "a\nb", "x".repeat(33)]) {
      expect(await run(bad)).toEqual({ ok: false, reason: "invalid_name" });
    }
    expect(await lookupClassicRankGuild("Delulu", "Windia", "", mockFetch as typeof fetch)).toEqual({
      ok: false,
      reason: "no_api_key"
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
