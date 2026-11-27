import "server-only";
import { MongoClient, MongoNetworkError, MongoServerSelectionError, MongoTopologyClosedError, type Db } from "mongodb";
import { classifyDbError, DB_PROBLEM_HINT, hintFor, redactText } from "./errors";
import { ensureIndexes } from "./indexes";
import { proxyConfig, proxyUriProblem, type ProxyConfig } from "./proxy-config";

/**
 * One shared MongoDB connection for the whole server.
 *
 * - The client is cached on `globalThis`, so dev hot-reload and warm Vercel functions
 *   reuse it instead of opening a new connection for every request.
 * - Short timeouts: a sleeping or blocked database gives a friendly error in ~5 s,
 *   not a page that hangs.
 * - The driver retries a failed read or write once by itself (retryReads/retryWrites),
 *   which covers short network blips and Atlas fail-overs.
 * - If the client closes (e.g. the first connect failed because the cluster was paused),
 *   it is thrown away and the next request makes a new one — the app recovers by itself.
 * - We never log the connection string (it holds the password).
 * - Optional SOCKS5 proxy (MONGODB_PROXY_HOST/PORT/USERNAME/PASSWORD, all four or none): on Vercel the
 *   connection goes through a fixed-IP proxy, so Atlas Network Access can list only that one IP. TLS stays
 *   on end to end (the proxy only relays encrypted bytes). Without the variables (local development)
 *   the app connects directly. Incomplete / invalid proxy settings → no connection at all (never a
 *   silent fallback to direct).
 */

export const DB_DOWN = "We can't reach the database right now. Please try again in a minute.";

/** A database problem with a message that is safe to show to the user. */
export class DbError extends Error {}

type Cache = { client: MongoClient; dbName: string; indexes?: Promise<void> };
const g = globalThis as typeof globalThis & { __taletalkMongo?: Cache };

type Settings = { uri: string; dbName: string; proxy: ProxyConfig; problem: string | null };

/** All database settings (read from env each time; cheap). `problem` is safe to show (never a value). */
function settings(): Settings | null {
  const uri = process.env.MONGODB_URI?.trim();
  const dbName = process.env.MONGODB_DB_NAME?.trim();
  if (!uri || !dbName) return null;
  const proxy = proxyConfig(process.env);
  const problem = proxy.mode === "invalid" ? proxy.problem : proxy.mode === "proxy" ? proxyUriProblem(uri) : null;
  return { uri, dbName, proxy, problem };
}

/** The settings from .env.local / Vercel, or null when they are missing or invalid (see dbSetupProblem). */
export function mongoEnv() {
  const s = settings();
  if (!s || s.problem) return null;
  return { uri: s.uri, dbName: s.dbName };
}

/** What is wrong with the database settings (safe text: names only), or null when they are fine. */
export function dbSetupProblem(): string | null {
  const s = settings();
  if (!s) return "MONGODB_URI and MONGODB_DB_NAME are not set";
  return s.problem ? `Proxy settings: ${s.problem}` : null;
}

/** "direct" (no proxy variables), "proxy" (all four valid), or "invalid". Names only, never values. */
export function connectionMode(): "direct" | "proxy" | "invalid" | "missing" {
  const s = settings();
  if (!s) return "missing";
  if (s.problem) return "invalid";
  return s.proxy.mode === "proxy" ? "proxy" : "direct";
}

let warnedDirectOnVercel = false;

function cache(): Cache {
  if (g.__taletalkMongo) return g.__taletalkMongo;
  const s = settings();
  if (!s) throw new DbError("The database is not set up yet: add MONGODB_URI and MONGODB_DB_NAME, then restart the app.");
  if (s.problem) throw new DbError(`Proxy settings: ${s.problem}.`);
  const viaProxy = s.proxy.mode === "proxy";
  if (!viaProxy && process.env.VERCEL === "1" && !warnedDirectOnVercel) {
    warnedDirectOnVercel = true;
    console.warn("[db] running on Vercel WITHOUT MONGODB_PROXY_* settings: connecting directly (Atlas must allow Vercel's changing IPs).");
  }
  const client = new MongoClient(s.uri, {
    appName: "taletalk",
    serverSelectionTimeoutMS: viaProxy ? 8_000 : 5_000, // how long we wait to find the cluster (one extra hop via the proxy)
    connectTimeoutMS: viaProxy ? 8_000 : 5_000,
    socketTimeoutMS: 30_000, // one slow query
    maxPoolSize: 10, // small pool: many serverless copies may run at once (M0 allows 500 connections)
    maxIdleTimeMS: 60_000, // close idle connections of frozen serverless functions
    retryReads: true,
    retryWrites: true,
    // SOCKS5 (needs the `socks` package). TLS to Atlas is forced on: the proxy only relays encrypted bytes.
    ...(s.proxy.mode === "proxy"
      ? {
          proxyHost: s.proxy.host,
          proxyPort: s.proxy.port,
          proxyUsername: s.proxy.username,
          proxyPassword: s.proxy.password,
          tls: true,
        }
      : {}),
  });
  const entry: Cache = { client, dbName: s.dbName };
  // A closed client never works again: forget it, so the next request connects fresh.
  client.on("topologyClosed", () => forget(entry));
  g.__taletalkMongo = entry;
  return entry;
}

function forget(entry: Cache) {
  if (g.__taletalkMongo === entry) g.__taletalkMongo = undefined;
}

/** After a "cluster not reachable" error: start over with a new client next time. */
export function resetIfBroken(err: unknown) {
  if (err instanceof MongoTopologyClosedError || err instanceof MongoServerSelectionError) {
    const entry = g.__taletalkMongo;
    if (entry) {
      forget(entry);
      void entry.client.close().catch(() => {});
    }
  }
}

/** The shared client (it connects by itself on the first query). */
export function mongoClient() {
  return cache().client;
}

/** The app database. Creates the indexes once per server start (safe to repeat). */
export async function getDb(): Promise<Db> {
  const c = cache();
  const db = c.client.db(c.dbName);
  c.indexes ??= ensureIndexes(db).catch((err) => {
    c.indexes = undefined; // try again on the next request
    logDbError("ensureIndexes", err);
    resetIfBroken(err);
    if (isDbDown(err)) throw new DbError(DB_DOWN, { cause: err }); // fail fast: do not wait twice
  });
  await c.indexes;
  return db;
}

/** True for "cannot reach the cluster" errors (paused cluster, blocked IP, no internet, timeout). */
export function isDbDown(err: unknown) {
  return (
    err instanceof MongoServerSelectionError ||
    err instanceof MongoNetworkError ||
    err instanceof MongoTopologyClosedError ||
    (err instanceof DbError && err.message === DB_DOWN)
  );
}

/**
 * Logs a database error WITHOUT secrets: a category (auth_failed, network_blocked, dns, timeout, …),
 * a hint, the error type/code and a redacted message (no connection string, user, host or IP).
 * On Vercel these lines appear in Project → Logs, so you can see WHY Atlas refused a connection.
 */
export function logDbError(where: string, err: unknown) {
  const e = err as { name?: string; code?: unknown; message?: string };
  const viaProxy = connectionMode() === "proxy";
  const problem = classifyDbError(err, { viaProxy });
  const proxy = proxyConfig(process.env);
  const secrets = [process.env.MONGODB_URI?.trim(), ...(proxy.mode === "proxy" ? [proxy.host, proxy.username, proxy.password] : [])];
  const msg = redactText(String(e?.message ?? err), secrets).slice(0, 300);
  resetIfBroken(err);
  console.error(
    `[db] ${where} failed: category=${problem}${viaProxy ? " via=proxy" : ""} (${e?.name ?? "Error"}${e?.code !== undefined ? ` code=${String(e.code)}` : ""}) ${msg} — hint: ${hintFor(problem, viaProxy)}`,
  );
}

/**
 * Quick health check for /api/health: ping + round-trip time. Never throws.
 * The public answer is deliberately coarse (ok / unreachable / not_configured); the exact reason
 * (auth_failed, network_blocked, dns, …) goes only to the server log.
 */
export async function pingDb(): Promise<{ ok: true; ms: number } | { ok: false; error: "not_configured" | "unreachable" | "error" }> {
  if (!mongoEnv()) {
    const proxyProblem = connectionMode() === "invalid";
    const category = proxyProblem ? "proxy_config" : "not_configured";
    console.error(`[db] ping failed: category=${category}${proxyProblem ? ` (${dbSetupProblem()})` : ""} — hint: ${DB_PROBLEM_HINT[category]}`);
    return { ok: false, error: "not_configured" };
  }
  const t = performance.now();
  try {
    await mongoClient().db(cache().dbName).command({ ping: 1 });
    return { ok: true, ms: Math.round(performance.now() - t) };
  } catch (err) {
    logDbError("ping", err);
    return { ok: false, error: isDbDown(err) ? "unreachable" : "error" };
  }
}
