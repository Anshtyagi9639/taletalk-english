import "server-only";
import { MongoClient, MongoNetworkError, MongoServerSelectionError, MongoTopologyClosedError, type Db } from "mongodb";
import { ensureIndexes } from "./indexes";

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
 */

export const DB_DOWN = "We can't reach the database right now. Please try again in a minute.";

/** A database problem with a message that is safe to show to the user. */
export class DbError extends Error {}

type Cache = { client: MongoClient; dbName: string; indexes?: Promise<void> };
const g = globalThis as typeof globalThis & { __taletalkMongo?: Cache };

/** The settings from .env.local / Vercel, or null when they are missing. */
export function mongoEnv() {
  const uri = process.env.MONGODB_URI?.trim();
  const dbName = process.env.MONGODB_DB_NAME?.trim();
  if (!uri || !dbName) return null;
  return { uri, dbName };
}

function cache(): Cache {
  if (g.__taletalkMongo) return g.__taletalkMongo;
  const env = mongoEnv();
  if (!env) throw new DbError("The database is not set up yet: add MONGODB_URI and MONGODB_DB_NAME, then restart the app.");
  const client = new MongoClient(env.uri, {
    appName: "taletalk",
    serverSelectionTimeoutMS: 5_000, // how long we wait to find the cluster
    connectTimeoutMS: 5_000,
    socketTimeoutMS: 30_000, // one slow query
    maxPoolSize: 10, // small pool: many serverless copies may run at once (M0 allows 500 connections)
    maxIdleTimeMS: 60_000, // close idle connections of frozen serverless functions
    retryReads: true,
    retryWrites: true,
  });
  const entry: Cache = { client, dbName: env.dbName };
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

/** Logs a database error without secrets: only the error type, code and a short message. */
export function logDbError(where: string, err: unknown) {
  const e = err as { name?: string; code?: unknown; codeName?: string; message?: string };
  const uri = process.env.MONGODB_URI?.trim();
  let msg = String(e?.message ?? err).slice(0, 300);
  if (uri) msg = msg.split(uri).join("<MONGODB_URI>");
  msg = msg.replace(/mongodb(\+srv)?:\/\/[^\s@]*@/gi, "mongodb$1://<credentials>@");
  resetIfBroken(err);
  console.error(`[db] ${where} failed: ${e?.name ?? "Error"}${e?.code !== undefined ? ` code=${String(e.code)}` : ""} ${msg}`);
}

/** Quick health check for /api/health: ping + round-trip time. Never throws. */
export async function pingDb(): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  if (!mongoEnv()) return { ok: false, error: "not configured" };
  const t = performance.now();
  try {
    await mongoClient().db(cache().dbName).command({ ping: 1 });
    return { ok: true, ms: Math.round(performance.now() - t) };
  } catch (err) {
    logDbError("ping", err);
    return { ok: false, error: isDbDown(err) ? "unreachable" : "error" };
  }
}
