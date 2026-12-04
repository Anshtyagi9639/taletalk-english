#!/usr/bin/env node
/**
 * A throwaway PostgreSQL server FOR LOCAL TESTS ONLY (PGlite = real PostgreSQL compiled to WebAssembly).
 * No installation, no Docker. Listens on 127.0.0.1 only; data is in memory and gone when it stops
 * (or in PG_LOCAL_DIR if you set it). Never used in production — the live app uses Neon.
 *
 *   node scripts/pg-local.mjs                       # port 55432
 *   DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres npm run db:migrate
 *
 * As a module: startLocalPg({ port }) → { url, close() }
 * Note: PGlite runs one query at a time (connections are queued), so it is fine for tests, not for load tests.
 */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

export async function startLocalPg({ port = 55432, dir } = {}) {
  const db = await PGlite.create(dir ? { dataDir: dir } : undefined);
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 50 });
  await server.start();
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await server.stop();
      await db.close();
    },
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}`) {
  const port = Number(process.env.PG_LOCAL_PORT || 55432);
  const pg = await startLocalPg({ port, dir: process.env.PG_LOCAL_DIR || undefined });
  console.log(`Local test PostgreSQL ready: ${pg.url}  (Ctrl+C to stop)`);
  const stop = async () => {
    await pg.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
