#!/usr/bin/env node
/**
 * Applies the SQL migrations in drizzle/ to a PostgreSQL database (Neon).
 *
 *   npm run db:migrate
 *
 * Uses DATABASE_URL_UNPOOLED (Neon's DIRECT connection string — best for schema changes), or DATABASE_URL.
 * Values come from the environment or .env.local; nothing secret is printed. Safe to run again: Drizzle records
 * applied migrations in drizzle.__drizzle_migrations and skips them.
 * TLS: always verified (sslmode → verify-full); a remote URL that turns TLS off is refused.
 */
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // environment only
}

/** Same TLS rules as lib/db/postgres.ts (kept small and dependency-free). */
export function pgConfig(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return { problem: "is not a valid postgresql:// connection string" };
  }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname) return { problem: "is not a valid postgresql:// connection string" };
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if (!local) {
    const mode = (url.searchParams.get("sslmode") ?? "").toLowerCase();
    if (["disable", "allow", "no-verify"].includes(mode)) return { problem: "turns TLS off (sslmode); keep sslmode=require" };
    url.searchParams.set("sslmode", "verify-full");
  }
  const channelBinding = (url.searchParams.get("channel_binding") ?? "").toLowerCase() === "require";
  url.searchParams.delete("channel_binding");
  return { connectionString: url.toString(), enableChannelBinding: channelBinding, local, pooled: /-pooler\./i.test(url.hostname) };
}

async function main() {
  const name = env.DATABASE_URL_UNPOOLED?.trim() ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  const raw = env[name]?.trim();
  if (!raw) {
    console.error("Set DATABASE_URL_UNPOOLED (Neon → Connect → turn OFF 'Connection pooling' → copy) or DATABASE_URL. Nothing was changed.");
    process.exit(1);
  }
  const c = pgConfig(raw);
  if (c.problem) {
    console.error(`${name} ${c.problem}. Nothing was changed.`);
    process.exit(1);
  }
  if (c.pooled) console.warn(`Note: ${name} is the POOLED connection; migrations work, but the direct (unpooled) one is recommended.`);
  const pool = new pg.Pool({ connectionString: c.connectionString, enableChannelBinding: c.enableChannelBinding, max: 1, connectionTimeoutMillis: 15_000 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    const { rows } = await pool.query("select count(*)::int as n from information_schema.tables where table_schema = 'public'");
    console.log(`Migrations applied (${name}${c.local ? ", local test database" : ""}). Tables in the database: ${rows[0].n}.`);
  } catch (err) {
    // Never print the connection string: only the error type / code and a short message without host names.
    const msg = String(err?.message ?? err).replace(/postgres(ql)?:\/\/\S+/gi, "<url>").replace(/[a-z0-9-]+(\.[a-z0-9-]+)*\.neon\.tech/gi, "<db-host>").slice(0, 200);
    console.error(`Migration failed (${err?.code ?? err?.name ?? "error"}): ${msg}`);
    process.exitCode = 1;
  } finally {
    await pool.end().catch(() => {});
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}`) await main();
