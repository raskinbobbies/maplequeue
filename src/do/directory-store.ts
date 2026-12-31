import { CLOSED_ROOM_PURGE_MS, ROOM_TTL_MS } from "../types.ts";
import { VERIFIED_PASS_TTL_MS } from "../verify.ts";

const MAX_WEB_OWNERS_PER_IGN = 5;

type WebRoomRow = {
  code: string;
  do_name: string;
  room_id: string;
  source: string;
  map_slug: string;
  map_name: string;
  short_name: string;
  ch: number;
  world: string;
  active_count: number;
  spot_count: number;
  queue_count: number;
  is_public: number;
  status: string;
  updated_at: number;
  expires_at: number;
}

function mapDirectoryRow(r: WebRoomRow, forceActive = false) {
  return {
    code: r.code,
    doName: r.do_name,
    roomId: r.room_id,
    source: r.source === "web" ? "web" : "discord",
    mapSlug: r.map_slug,
    mapName: r.map_name,
    shortName: r.short_name,
    ch: r.ch,
    world: r.world === "Zenith" ? "Zenith" : "Windia",
    activeCount: r.active_count,
    spotCount: r.spot_count,
    queueCount: r.queue_count,
    isPublic: r.is_public === 1,
    status: forceActive || r.status === "active" ? "active" : "closed",
    updatedAt: r.updated_at,
    expiresAt: r.expires_at
  };
}

/** Prune expired passes and return the live ones, newest first. */
function verifiedOwnerRows(
  sql: SqlStorage,
  ignLower: string,
  world: string
): Array<{ ign: string; owner_id: string; verified_at: number }> {
  sql.exec(
    "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND verified_at <= ?",
    ignLower,
    world,
    Date.now() - VERIFIED_PASS_TTL_MS
  );
  return sql
    .exec<{ ign: string; owner_id: string; verified_at: number }>(
      "SELECT ign, owner_id, verified_at FROM verified_ign_owners WHERE ign_lower = ? AND world = ? ORDER BY verified_at DESC, rowid DESC",
      ignLower,
      world
    )
    .toArray();
}

// Active and reserved rows can outlive the board's inactivity deadline while
// the board is still recoverable. Closed rows already carry the recovery deadline.
function pruneRoomCodes(sql: DurableObjectStorage["sql"], now: number) {
  const cutoff = now - 3600_000;
  sql.exec(
    "DELETE FROM web_rooms WHERE expires_at < ? OR (status = 'closed' AND expires_at < ?)",
    cutoff - CLOSED_ROOM_PURGE_MS, cutoff
  );
}

/** Handles `/directory*` and `/verified-ign` Durable Object store routes. */
export async function handleDirectoryStoreRequest(
  storage: DurableObjectStorage,
  url: URL,
  request: Request
): Promise<Response | null> {
  const { sql } = storage;

  if (url.pathname === "/directory" && request.method === "GET") {
    const now = Date.now();
    pruneRoomCodes(sql, now);
    const code = url.searchParams.get("code");
    if (code) {
      const rows = sql
        .exec<WebRoomRow>("SELECT * FROM web_rooms WHERE code = ? LIMIT 1", code)
        .toArray();
      const r = rows[0];
      return Response.json({ entry: r ? mapDirectoryRow(r) : null });
    }
    const rows = sql
      .exec<WebRoomRow>(
        "SELECT * FROM web_rooms WHERE is_public = 1 AND status = 'active' AND expires_at > ? ORDER BY updated_at DESC LIMIT 30",
        now
      )
      .toArray();
    return Response.json({
      rooms: rows.map((r) => mapDirectoryRow(r, true))
    });
  }

  if (url.pathname === "/directory/claim" && request.method === "POST") {
    const b = (await request.json()) as {
      code?: string;
      doName?: string;
      roomId?: string;
      expiresAt?: number;
    };
    if (!b?.code || !b.doName || !b.roomId) {
      return new Response("Invalid directory claim", { status: 400 });
    }
    const now = Date.now();
    pruneRoomCodes(sql, now);
    // Check and insert run with no await between them, so two boards cannot claim one code.
    // Any row counts as taken: its expiry can lag behind a room that is still in use.
    const holder = sql
      .exec<{ do_name: string }>("SELECT do_name FROM web_rooms WHERE code = ? LIMIT 1", b.code)
      .toArray()[0];
    if (holder) {
      if (holder.do_name !== b.doName) return Response.json({ claimed: false });
      sql.exec(
        "UPDATE web_rooms SET expires_at = MAX(expires_at, ?) WHERE code = ?",
        b.expiresAt ?? now + ROOM_TTL_MS,
        b.code
      );
      return Response.json({ claimed: true });
    }
    // 'reserved' reads back as closed until the open board upserts its real entry
    sql.exec(
      `INSERT INTO web_rooms (
         code, do_name, room_id, source, map_slug, map_name, short_name,
         ch, world, active_count, spot_count, queue_count, is_public, status, updated_at, expires_at
       ) VALUES (?, ?, ?, 'discord', 'custom', 'Map', 'Map', 1, 'Windia', 0, 1, 0, 0, 'reserved', ?, ?)`,
      b.code,
      b.doName,
      b.roomId,
      now,
      b.expiresAt ?? now + ROOM_TTL_MS
    );
    return Response.json({ claimed: true });
  }

  if (url.pathname === "/directory" && request.method === "PUT") {
    const b = (await request.json()) as {
      code?: string;
      doName?: string;
      roomId?: string;
      source?: string;
      mapSlug?: string;
      mapName?: string;
      shortName?: string;
      ch?: number;
      world?: string;
      activeCount?: number;
      spotCount?: number;
      queueCount?: number;
      isPublic?: boolean;
      status?: string;
      updatedAt?: number;
      expiresAt?: number;
    };
    if (!b?.code || !b.doName || !b.roomId) {
      return new Response("Invalid directory entry", { status: 400 });
    }
    sql.exec(
      `INSERT INTO web_rooms (
         code, do_name, room_id, source, map_slug, map_name, short_name,
         ch, world, active_count, spot_count, queue_count, is_public, status, updated_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         room_id = excluded.room_id,
         source = excluded.source,
         map_slug = excluded.map_slug,
         map_name = excluded.map_name,
         short_name = excluded.short_name,
         ch = excluded.ch,
         world = excluded.world,
         active_count = excluded.active_count,
         spot_count = excluded.spot_count,
         queue_count = excluded.queue_count,
         is_public = excluded.is_public,
         status = excluded.status,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at
       WHERE web_rooms.do_name = excluded.do_name`,
      b.code,
      b.doName,
      b.roomId,
      b.source === "web" ? "web" : "discord",
      b.mapSlug ?? "custom",
      b.mapName ?? "Map",
      b.shortName ?? "Map",
      b.ch ?? 1,
      b.world === "Zenith" ? "Zenith" : "Windia",
      b.activeCount ?? 0,
      b.spotCount ?? 1,
      b.queueCount ?? 0,
      b.isPublic ? 1 : 0,
      b.status === "active" ? "active" : "closed",
      b.updatedAt ?? Date.now(),
      b.expiresAt ?? Date.now() + (b.status === "active" ? ROOM_TTL_MS : CLOSED_ROOM_PURGE_MS)
    );
    return Response.json({ ok: true });
  }

  if (url.pathname === "/verified-ign" && request.method === "GET") {
    const ign = (url.searchParams.get("ign") ?? "").trim();
    const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
    if (!ign) return Response.json({ record: null });
    const rows = verifiedOwnerRows(sql, ign.toLowerCase(), world);
    const latest = rows[0];
    return Response.json({
      record: latest
        ? {
            ign: latest.ign,
            world,
            ownerId: latest.owner_id,
            ownerIds: rows.map((r) => r.owner_id),
            verifiedAt: latest.verified_at
          }
        : null
    });
  }

  if (url.pathname === "/verified-ign" && request.method === "PUT") {
    const b = (await request.json()) as {
      ign?: string;
      world?: string;
      ownerId?: string;
      verifiedAt?: number;
      force?: boolean;
      requireOwnerId?: string;
    };
    const ign = String(b?.ign ?? "").trim();
    const world = b?.world === "Zenith" ? "Zenith" : "Windia";
    const ownerId = String(b?.ownerId ?? "").trim();
    if (!ign || !ownerId) return new Response("Invalid verified IGN", { status: 400 });
    const ignLower = ign.toLowerCase();
    const verifiedAt = typeof b.verifiedAt === "number" ? b.verifiedAt : Date.now();
    // Callers only claim after the player proved control of the character
    const granted = storage.transactionSync(() => {
      const current = verifiedOwnerRows(sql, ignLower, world);
      // A delegated claim is only as good as the owner it is delegated from
      if (b.requireOwnerId && !current.some((row) => row.owner_id === b.requireOwnerId)) return false;
      if (b.force) {
        sql.exec(
          "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ?",
          ignLower,
          world
        );
      } else if (ownerId.startsWith("discord:")) {
        sql.exec(
          "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id LIKE 'discord:%' AND owner_id != ?",
          ignLower,
          world,
          ownerId
        );
      }
      sql.exec(
        `INSERT INTO verified_ign_owners (ign_lower, world, owner_id, ign, verified_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ign_lower, world, owner_id) DO UPDATE SET
           ign = excluded.ign,
           verified_at = excluded.verified_at`,
        ignLower,
        world,
        ownerId,
        ign,
        verifiedAt
      );
      if (ownerId.startsWith("web:")) {
        const others = verifiedOwnerRows(sql, ignLower, world).filter(
          (r) => r.owner_id.startsWith("web:") && r.owner_id !== ownerId
        );
        for (const evicted of others.slice(MAX_WEB_OWNERS_PER_IGN - 1)) {
          sql.exec(
            "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id = ?",
            ignLower,
            world,
            evicted.owner_id
          );
        }
      }
      return true;
    });
    if (!granted) {
      return Response.json(
        { ok: false, code: "HANDOFF_REVOKED", error: "That Discord account is no longer verified for this character." },
        { status: 403 }
      );
    }
    const ownerIds = verifiedOwnerRows(sql, ignLower, world).map((r) => r.owner_id);
    return Response.json({ ok: true, record: { ign, world, ownerId, ownerIds, verifiedAt } });
  }

  if (url.pathname === "/verified-ign" && request.method === "DELETE") {
    const ign = (url.searchParams.get("ign") ?? "").trim();
    const world = (url.searchParams.get("world") ?? "Windia") === "Zenith" ? "Zenith" : "Windia";
    const ownerId = (url.searchParams.get("ownerId") ?? "").trim();
    const force = url.searchParams.get("force") === "1";
    const all = url.searchParams.get("all") === "1";
    if (all && ownerId) {
      sql.exec("DELETE FROM verified_ign_owners WHERE owner_id = ?", ownerId);
      return Response.json({ ok: true });
    }
    if (!ign) return new Response("Missing ign", { status: 400 });
    if (force) {
      sql.exec(
        "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ?",
        ign.toLowerCase(),
        world
      );
    } else if (ownerId) {
      sql.exec(
        "DELETE FROM verified_ign_owners WHERE ign_lower = ? AND world = ? AND owner_id = ?",
        ign.toLowerCase(),
        world,
        ownerId
      );
    }
    return Response.json({ ok: true });
  }

  return null;
}
