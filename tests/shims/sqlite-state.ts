import { MapRoomDO } from "../../src/room-do.ts";
import type { Env } from "../../src/types.ts";

/** Durable Object state backed by real in-memory SQLite, so the DO's SQL actually runs. */
export function createSqliteState() {
  // getBuiltinModule keeps Vite from trying to bundle node:sqlite
  const { DatabaseSync } = (globalThis as any).process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...params: unknown[]) {
      // Schema scripts hold several statements, which prepare() cannot run
      let rows: unknown[] = [];
      if (params.length === 0 && query.trim().replace(/;$/, "").includes(";")) db.exec(query);
      else rows = db.prepare(query).all(...params);
      return { toArray: () => rows };
    }
  };
  const state = {
    blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    waitUntil: () => {},
    getWebSockets: () => [],
    storage: {
      sql,
      transactionSync: <T>(fn: () => T): T => fn(),
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {}
    }
  } as unknown as DurableObjectState;
  return { state, sql };
}

/** MAP_ROOMS namespace serving one real MapRoomDO per name. */
export function createRoomNamespace(env: Env) {
  const rooms = new Map<string, MapRoomDO>();
  return {
    idFromName: (name: string) => name,
    get: (name: string) => {
      let room = rooms.get(name);
      if (!room) {
        room = new MapRoomDO(createSqliteState().state, env);
        rooms.set(name, room);
      }
      return {
        fetch: (url: string, init?: RequestInit) => room.fetch(new Request(url, init)),
        alarm: () => room.alarm()
      };
    }
  } as unknown as DurableObjectNamespace;
}
