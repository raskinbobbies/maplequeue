import { isAllowedClassicRankPhotoUrl } from "../classicrank.ts";
import { MAX_SPOTS, type PresetSpot, type UserProfile } from "../types.ts";

/** Handles `/profile*`, `/launcher`, and `/template` Durable Object store routes. */
export async function handleProfileStoreRequest(
  sql: SqlStorage,
  url: URL,
  request: Request
): Promise<Response | null> {
  if (url.pathname === "/profile-by-ign" && request.method === "GET") {
    const ign = (url.searchParams.get("ign") ?? "").trim();
    const world = (url.searchParams.get("world") ?? "").trim();
    if (!ign || !world) return Response.json({ userId: null });
    const rows = sql
      .exec<{ user_id: string }>(
        "SELECT user_id FROM user_profiles WHERE LOWER(ign) = LOWER(?) AND world = ? ORDER BY verified DESC, updated_at DESC LIMIT 1",
        ign,
        world
      )
      .toArray();
    return Response.json({ userId: rows[0]?.user_id ?? null });
  }

  if (url.pathname === "/profile" && request.method === "GET") {
    const userId = url.searchParams.get("userId") ?? "";
    if (!userId) return Response.json({ profile: null });
    const rows = sql
      .exec<{
        user_id: string;
        ign: string;
        world: string;
        job: string | null;
        level: number | null;
        photo_url: string;
        verified: number | null;
        verified_at: number | null;
        updated_at: number;
      }>(
        "SELECT user_id, ign, world, job, level, photo_url, verified, verified_at, updated_at FROM user_profiles WHERE user_id = ? LIMIT 1",
        userId
      )
      .toArray();
    const r = rows[0];
    const profile: UserProfile | null =
      r && isAllowedClassicRankPhotoUrl(r.photo_url)
        ? {
            userId: r.user_id,
            ign: r.ign,
            world: r.world === "Zenith" ? "Zenith" : "Windia",
            job: r.job,
            level: r.level,
            photoUrl: r.photo_url,
            verified: r.verified === 1,
            verifiedAt: r.verified_at ?? null,
            updatedAt: r.updated_at
          }
        : null;
    return Response.json({ profile });
  }

  if (url.pathname === "/profile" && request.method === "PUT") {
    const body = (await request.json()) as UserProfile;
    if (!body?.userId || !body.ign || !isAllowedClassicRankPhotoUrl(body.photoUrl)) {
      return new Response("Invalid profile", { status: 400 });
    }
    sql.exec(
      `INSERT INTO user_profiles (user_id, ign, world, job, level, photo_url, verified, verified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         ign = excluded.ign,
         world = excluded.world,
         job = excluded.job,
         level = excluded.level,
         photo_url = excluded.photo_url,
         verified = excluded.verified,
         verified_at = excluded.verified_at,
         updated_at = excluded.updated_at`,
      body.userId,
      body.ign,
      body.world === "Zenith" ? "Zenith" : "Windia",
      body.job ?? null,
      body.level ?? null,
      body.photoUrl,
      body.verified ? 1 : 0,
      body.verifiedAt ?? null,
      body.updatedAt || Date.now()
    );
    return Response.json({ ok: true });
  }

  if (url.pathname === "/profile" && request.method === "DELETE") {
    const userId = url.searchParams.get("userId") ?? "";
    if (userId) {
      sql.exec("DELETE FROM user_profiles WHERE user_id = ?", userId);
    }
    return Response.json({ ok: true });
  }

  if (url.pathname === "/launcher" && request.method === "GET") {
    const channelId = url.searchParams.get("channelId") ?? "";
    if (!channelId) return Response.json({ messageId: null });
    const rows = sql
      .exec<{ launcher_message_id: string }>(
        "SELECT launcher_message_id FROM channel_meta WHERE channel_id = ? LIMIT 1",
        channelId
      )
      .toArray();
    return Response.json({ messageId: rows[0]?.launcher_message_id ?? null });
  }

  if (url.pathname === "/launcher" && request.method === "PUT") {
    const body = (await request.json()) as { channelId?: string; messageId?: string };
    if (!body?.channelId || !body.messageId) {
      return new Response("Invalid launcher meta", { status: 400 });
    }
    sql.exec(
      `INSERT INTO channel_meta (channel_id, launcher_message_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         launcher_message_id = excluded.launcher_message_id,
         updated_at = excluded.updated_at`,
      body.channelId,
      body.messageId,
      Date.now()
    );
    return Response.json({ ok: true });
  }

  if (url.pathname === "/template" && request.method === "GET") {
    const mapSlug = url.searchParams.get("mapSlug") ?? "";
    if (!mapSlug || mapSlug === "custom") return Response.json({ spots: null });
    const rows = sql
      .exec<{ spots_json: string }>(
        "SELECT spots_json FROM map_templates WHERE map_slug = ? LIMIT 1",
        mapSlug
      )
      .toArray();
    if (!rows[0]) return Response.json({ spots: null });
    try {
      const parsed = JSON.parse(rows[0].spots_json) as PresetSpot[];
      return Response.json({ spots: Array.isArray(parsed) && parsed.length > 0 ? parsed : null });
    } catch {
      return Response.json({ spots: null });
    }
  }

  if (url.pathname === "/template" && request.method === "PUT") {
    const body = (await request.json()) as { mapSlug?: string; spots?: PresetSpot[] };
    if (
      !body?.mapSlug ||
      body.mapSlug === "custom" ||
      !/^[a-z0-9_-]{1,24}$/i.test(body.mapSlug) ||
      !Array.isArray(body.spots) ||
      body.spots.length === 0 ||
      body.spots.length > MAX_SPOTS
    ) {
      return new Response("Invalid map template", { status: 400 });
    }
    const cleanSpots: PresetSpot[] = body.spots.map((s) => ({
      label: String(s.label ?? "").slice(0, 24),
      x: Math.max(0.05, Math.min(0.95, Number(s.x))),
      y: Math.max(0.05, Math.min(0.95, Number(s.y)))
    }));
    if (cleanSpots.some((s) => !s.label || !Number.isFinite(s.x) || !Number.isFinite(s.y))) {
      return new Response("Invalid spot coordinates", { status: 400 });
    }
    sql.exec(
      `INSERT INTO map_templates (map_slug, spots_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(map_slug) DO UPDATE SET
         spots_json = excluded.spots_json,
         updated_at = excluded.updated_at`,
      body.mapSlug,
      JSON.stringify(cleanSpots),
      Date.now()
    );
    return Response.json({ ok: true });
  }

  return null;
}
