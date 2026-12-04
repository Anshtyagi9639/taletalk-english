import "server-only";
import { attachDatabasePool } from "@vercel/functions";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, types } from "pg";
import { classifyDbError, DB_PROBLEM_HINT, redactText, type DbProblem } from "./errors";
import * as schema from "./schema";

/**
 * One shared PostgreSQL connection pool for the whole server (Neon).
 *
 * - DATABASE_URL = Neon's POOLED connection string (host contains "-pooler"): safe for many serverless copies.
 * - TLS is always on with full certificate + host name checks (sslmode → verify-full). A connection string that
 *   turns TLS off is refused, except for a database on this computer (127.0.0.1 / localhost: local tests only).
 *   `channel_binding=require` (Neon's default) is honoured.
 * - The pool lives on `globalThis` (reused by warm Vercel functions and dev hot-reload). On Vercel,
 *   attachDatabasePool() lets Fluid compute close idle connections before a function is suspended.
 * - Short timeouts: an unreachable database gives a friendly error in seconds, not a page that hangs.
 *   (Neon scales to zero after 5 idle minutes; waking up usually takes well under a second.)
 * - Never logs the connection string, host, user or password.
 */

export const DB_DOWN = "We can't reach the database right now. Please try again in a minute.";

/** A database problem with a message that is safe to show to the user. */
export class DbError extends Error {}

// DATE columns ("YYYY-MM-DD", my local day) stay strings: no time zone shifts. (Drizzle also maps them.)
types.setTypeParser(types.builtins.DATE, (v) => v);

export type Db = NodePgDatabase<typeof schema>;
type Cache = { pool: Pool; db: Db; key: string };
const g = globalThis as typeof globalThis & { __taletalkPg?: Cache };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Reads DATABASE_URL into a safe pool configuration, or a problem (setting names only, never values).
 * Exported for the diagnostics script and the tests.
 */
export function databaseConfig(env: Record<string, string | undefined> = process.env):
  | { ok: true; connectionString: string; channelBinding: boolean; local: boolean; pooled: boolean }
  | { ok: false; problem: string } {
  const raw = env.DATABASE_URL?.trim();
  if (!raw) return { ok: false, problem: "DATABASE_URL is not set" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: "DATABASE_URL is not a valid postgresql:// connection string" };
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    return { ok: false, problem: "DATABASE_URL is not a valid postgresql:// connection string" };
  }
  if (!url.hostname || !url.username || url.pathname.length < 2) {
    return { ok: false, problem: "DATABASE_URL is not a valid postgresql:// connection string (host, user and database name are needed)" };
  }
  const local = LOCAL_HOSTS.has(url.hostname.replace(/^\[|\]$/g, ""));
  const mode = (url.searchParams.get("sslmode") ?? "").toLowerCase();
  if (!local) {
    if (["disable", "allow", "no-verify"].includes(mode) || url.searchParams.get("ssl") === "false") {
      return { ok: false, problem: "DATABASE_URL turns TLS off (sslmode); keep sslmode=require" };
    }
    // Always verify the server certificate and host name (pg treats "require" like this today; be explicit).
    url.searchParams.set("sslmode", "verify-full");
    url.searchParams.delete("uselibpqcompat");
  }
  const channelBinding = (url.searchParams.get("channel_binding") ?? "").toLowerCase() === "require";
  url.searchParams.delete("channel_binding"); // pg uses the enableChannelBinding option instead
  return { ok: true, connectionString: url.toString(), channelBinding, local, pooled: /-pooler\./i.test(url.hostname) };
}

/** What is wrong with the database settings (safe text: names only), or null when they are fine. */
export function dbSetupProblem(): string | null {
  const c = databaseConfig();
  return c.ok ? null : c.problem;
}

function cache(): Cache {
  const c = databaseConfig();
  if (!c.ok) throw new DbError(c.problem === "DATABASE_URL is not set" ? "The database is not set up yet: add DATABASE_URL, then restart the app." : `Database settings: ${c.problem}.`);
  const key = `${c.connectionString}|${c.channelBinding}`;
  if (g.__taletalkPg?.key === key) return g.__taletalkPg;
  if (g.__taletalkPg) void g.__taletalkPg.pool.end().catch(() => {}); // settings changed (dev): start over

  const pool = new Pool({
    connectionString: c.connectionString,
    enableChannelBinding: c.channelBinding,
    max: 5, // per server instance; Neon's pooler (PgBouncer) shares the real connections
    idleTimeoutMillis: 10_000, // close idle connections quickly (lets Neon scale to zero)
    connectionTimeoutMillis: 10_000, // includes a cold start of the Neon compute
    query_timeout: 30_000, // one slow query
    allowExitOnIdle: true,
  });
  // An idle connection that breaks (e.g. Neon suspended the compute) must never crash the server.
  pool.on("error", (err) => logDbError("idle connection", err));
  if (process.env.VERCEL === "1") attachDatabasePool(pool);
  const entry: Cache = { pool, db: drizzle(pool, { schema }), key };
  g.__taletalkPg = entry;
  return entry;
}

/** The app database (Drizzle). Throws a DbError with a friendly message if DATABASE_URL is missing / invalid. */
export function getDb(): Db {
  return cache().db;
}

/** The raw pool (Better Auth uses the same pool through Drizzle). */
export function getPool(): Pool {
  return cache().pool;
}

const DOWN_CATEGORIES = new Set<DbProblem>(["dns", "network_blocked", "timeout", "tls", "connection_closed", "quota", "too_many_connections", "auth_failed"]);

/** True for "cannot reach / use the database" errors (no internet, wrong password, suspended project, timeout). */
export function isDbDown(err: unknown) {
  if (err instanceof DbError) return err.message === DB_DOWN;
  return DOWN_CATEGORIES.has(classifyDbError(err));
}

/** True for PostgreSQL's "unique violation" (a unique index said no). */
export function isDuplicate(err: unknown) {
  return (err as { code?: unknown })?.code === "23505" || (err as { cause?: { code?: unknown } })?.cause?.code === "23505";
}

/** Values that must never appear in a log line. */
function secrets(): string[] {
  const out: string[] = [];
  for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    out.push(raw);
    try {
      const u = new URL(raw);
      out.push(decodeURIComponent(u.password), decodeURIComponent(u.username), u.hostname);
    } catch {
      // not a URL: the whole value is redacted above
    }
  }
  return out.filter((s) => s.length >= 4);
}

/**
 * Logs a database error WITHOUT secrets: a category (auth_failed, timeout, quota, …), a hint, the error code
 * and a redacted message (no connection string, user, host or IP). On Vercel these lines are in Project → Logs.
 */
export function logDbError(where: string, err: unknown) {
  const e = err as { name?: string; code?: unknown; message?: string };
  const problem = classifyDbError(err);
  const msg = redactText(String(e?.message ?? err), secrets()).slice(0, 300);
  console.error(
    `[db] ${where} failed: category=${problem} (${e?.name ?? "Error"}${e?.code !== undefined ? ` code=${String(e.code)}` : ""}) ${msg} — hint: ${DB_PROBLEM_HINT[problem]}`,
  );
}

/**
 * Quick health check for /api/health: `SELECT 1` + round-trip time. Never throws.
 * The public answer is coarse (ok / unreachable / not_configured / error); the exact reason goes only to the log.
 * Note: every call wakes the Neon compute (free plan: limited compute hours), so do not ping it every few minutes.
 */
export async function pingDb(): Promise<{ ok: true; ms: number } | { ok: false; error: "not_configured" | "unreachable" | "error" }> {
  const problem = dbSetupProblem();
  if (problem) {
    const category = problem === "DATABASE_URL is not set" ? "not_configured" : "bad_uri";
    console.error(`[db] ping failed: category=${category} (${problem}) — hint: ${DB_PROBLEM_HINT[category]}`);
    return { ok: false, error: "not_configured" };
  }
  const t = performance.now();
  try {
    await getPool().query("select 1");
    return { ok: true, ms: Math.round(performance.now() - t) };
  } catch (err) {
    logDbError("ping", err);
    return { ok: false, error: isDbDown(err) ? "unreachable" : "error" };
  }
}
