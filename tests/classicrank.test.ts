import { describe, expect, it, vi } from "vitest";
import { isAllowedClassicRankPhotoUrl, lookupClassicRankCharacter } from "../src/classicrank.ts";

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

    // Falls back to /api/avatar redirect on 429
    const fallback = await lookupClassicRankCharacter("RateLimited", "Zenith", mockFetch);
    expect(fallback).toEqual({
      ok: true,
      character: {
        ign: "RateLimited",
        world: "Zenith",
        level: null,
        job: null,
        photoUrl: "https://classicrank.com/photos/20202.png"
      }
    });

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
