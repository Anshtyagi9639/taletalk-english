import "server-only";
import { promises as dns } from "node:dns";
import { MongoClient, MongoNetworkError, MongoServerSelectionError, MongoTopologyClosedError, type Db } from "mongodb";
import { classifyDbError, DB_PROBLEM_HINT, hintFor, redactText, type DbProblem } from "./errors";
import { ensureIndexes } from "./indexes";
import { startProxyBridge, type Bridge } from "./proxy-bridge";
import { proxyConfig, proxyUriProblem, uriTargets, type ProxyConfig } from "./proxy-config";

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
 * - SOCKS5 proxy (MONGODB_PROXY_*; see lib/db/proxy-config.ts): REQUIRED on Vercel (with TLS to the proxy),
 *   optional locally. The driver talks to an in-process bridge on 127.0.0.1 (lib/db/proxy-bridge.ts) that
 *   forwards over TLS with certificate validation and only allows this cluster's exact Atlas servers on
 *   port 27017. TLS to Atlas stays on end to end. Missing / invalid settings where the proxy is required
 *   → no connection at all (never a fallback to a direct connection).
 * - Call `await prepareDb()` before using `mongoClient()` (getDb / pingDb / getAuthReady do it): it resolves
 *   the Atlas servers and starts the bridge once per server instance.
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

let warnedDirect = false;

// ---------------------------------------------------------------------------
// Proxy bridge (one per server instance)
// ---------------------------------------------------------------------------

type BridgeState = { bridge: Bridge; allowed: Set<string>; resolvedAt: number; refreshing?: boolean };

/** Atlas can replace cluster servers: look the SRV record up again after this long (in the background). */
const ALLOWLIST_MAX_AGE_MS = 60 * 60_000;
/** After a failed refresh, keep the current list and try again after this long. */
const ALLOWLIST_RETRY_MS = 5 * 60_000;
const gb = globalThis as typeof globalThis & { __taletalkBridge?: BridgeState; __taletalkBridgeStarting?: Promise<BridgeState> };

/** This cluster's exact Atlas servers ("host:27017"), from the SRV record (or the host list in the URI). */
async function atlasDestinations(uri: string): Promise<Set<string>> {
  const t = uriTargets(uri);
  const list = t.srv ? (await dns.resolveSrv(`_mongodb._tcp.${t.srv}`)).map((r) => ({ host: r.name.toLowerCase(), port: r.port })) : t.hosts;
  // Only port 27017 (Atlas); anything else in DNS / the URI is ignored, so it will be refused.
  return new Set(list.filter((h) => h.port === 27017 && h.host).map((h) => `${h.host}:27017`));
}

/**
 * Refreshes the bridge's allowed Atlas servers from DNS when the list is older than ALLOWLIST_MAX_AGE_MS.
 * Runs in the background (never delays a request); on failure / an empty answer the current list is kept.
 * (A destination refused by the bridge also forces a fresh lookup at once: see resetIfBroken.)
 */
function refreshAllowlist(state: BridgeState, uri: string) {
  if (state.refreshing || Date.now() - state.resolvedAt < ALLOWLIST_MAX_AGE_MS) return;
  state.refreshing = true;
  void atlasDestinations(uri)
    .then((next) => {
      if (next.size === 0) throw new Error("empty");
      state.bridge.setAllowed(next);
      state.allowed = next;
      state.resolvedAt = Date.now();
    })
    .catch(() => {
      state.resolvedAt = Date.now() - ALLOWLIST_MAX_AGE_MS + ALLOWLIST_RETRY_MS;
      console.warn("[db] could not refresh the Atlas server list from DNS; keeping the current list (next try in 5 min)");
    })
    .finally(() => {
      state.refreshing = false;
    });
}

/**
 * Starts the TLS bridge if proxy mode is on (once per instance; concurrent callers share it).
 * Must run before `mongoClient()` in proxy mode. Failures are logged safely and become DB_DOWN.
 */
export async function prepareDb(): Promise<void> {
  const s = settings();
  if (!s || s.problem || s.proxy.mode !== "proxy") return;
  if (gb.__taletalkBridge) return refreshAllowlist(gb.__taletalkBridge, s.uri);
  const proxy = s.proxy;
  gb.__taletalkBridgeStarting ??= (async () => {
    const allowed = await atlasDestinations(s.uri);
    if (allowed.size === 0) throw new DbError("no Atlas servers on port 27017 were found for MONGODB_URI");
    const bridge = await startProxyBridge({ upstream: { host: proxy.host, port: proxy.port, tls: proxy.tls }, allowed });
    if (!proxy.tls) console.warn("[db] proxy WITHOUT TLS (local only): the proxy login is sent in clear text. On Vercel TLS is required.");
    return { bridge, allowed, resolvedAt: Date.now() };
  })();
  try {
    gb.__taletalkBridge = await gb.__taletalkBridgeStarting;
  } catch (err) {
    gb.__taletalkBridgeStarting = undefined; // try again on the next request
    logDbError("prepare proxy", err);
    throw new DbError(DB_DOWN, { cause: err });
  }
}

/** The bridge's last problem if it is recent (it explains TLS / proxy failures better than the driver's error). */
function recentBridgeProblem(): { category: DbProblem; detail: string } | null {
  const p = gb.__taletalkBridge?.bridge.lastProblem;
  return p && Date.now() - p.at < 30_000 ? { category: p.category, detail: p.detail } : null;
}

/** Safe facts for diagnostics (never values): proxy transport and bridge counters. */
export function proxyStatus() {
  const s = settings();
  const b = gb.__taletalkBridge;
  return {
    mode: connectionMode(),
    transport: s?.proxy.mode === "proxy" ? (s.proxy.tls ? (s.proxy.tls.cert ? "tls+client-cert" : "tls") : "plain") : null,
    required: s?.proxy.mode === "proxy" ? s.proxy.required : null,
    allowedDestinations: b?.allowed.size ?? 0,
    allowlistAgeMinutes: b ? Math.floor((Date.now() - b.resolvedAt) / 60_000) : null,
    stats: b ? { ...b.bridge.stats } : null,
  };
}

function cache(): Cache {
  if (g.__taletalkMongo) return g.__taletalkMongo;
  const s = settings();
  if (!s) throw new DbError("The database is not set up yet: add MONGODB_URI and MONGODB_DB_NAME, then restart the app.");
  if (s.problem) throw new DbError(`Proxy settings: ${s.problem}.`);
  const viaProxy = s.proxy.mode === "proxy";
  const bridge = gb.__taletalkBridge?.bridge;
  if (viaProxy && !bridge) throw new DbError("Proxy settings: internal error: prepareDb() must run before the database client is created.");
  if (!viaProxy && !warnedDirect && process.env.VERCEL === "1") {
    warnedDirect = true;
    console.warn("[db] MONGODB_PROXY_MODE=off on Vercel: connecting directly (Atlas must allow Vercel's changing IPs).");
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
    // SOCKS5 via the in-process bridge (127.0.0.1) → TLS → the remote proxy. Needs the `socks` package.
    // TLS to Atlas is forced on (with normal certificate checks): the proxy only relays encrypted bytes.
    ...(s.proxy.mode === "proxy" && bridge
      ? {
          proxyHost: "127.0.0.1",
          proxyPort: bridge.port,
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
    // The bridge blocked a destination: Atlas may have new servers → look them up again next time.
    const b = gb.__taletalkBridge;
    if (b && b.bridge.lastProblem?.category === "proxy_refused") {
      gb.__taletalkBridge = undefined;
      gb.__taletalkBridgeStarting = undefined;
      void b.bridge.close();
    }
  }
}

/** The shared client (it connects by itself on the first query). */
export function mongoClient() {
  return cache().client;
}

/** The app database. Creates the indexes once per server start (safe to repeat). */
export async function getDb(): Promise<Db> {
  await prepareDb();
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
  // In proxy mode the bridge knows the real reason (e.g. "certificate not signed by MONGODB_PROXY_TLS_CA");
  // the driver only sees "connection closed".
  const fromBridge = viaProxy ? recentBridgeProblem() : null;
  const problem = fromBridge?.category ?? classifyDbError(err, { viaProxy });
  const proxy = proxyConfig(process.env);
  const secrets = [process.env.MONGODB_URI?.trim(), ...(proxy.mode === "proxy" ? [proxy.host, proxy.username, proxy.password, proxy.tls?.servername] : [])];
  const msg = redactText(String(e?.message ?? err), secrets).slice(0, 300);
  resetIfBroken(err);
  console.error(
    `[db] ${where} failed: category=${problem}${viaProxy ? " via=proxy" : ""}${fromBridge ? ` (${fromBridge.detail})` : ""} (${e?.name ?? "Error"}${e?.code !== undefined ? ` code=${String(e.code)}` : ""}) ${msg} — hint: ${hintFor(problem, viaProxy)}`,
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
    await prepareDb();
    await mongoClient().db(cache().dbName).command({ ping: 1 });
    return { ok: true, ms: Math.round(performance.now() - t) };
  } catch (err) {
    // prepareDb() already logged its own failure (then it throws DB_DOWN): do not log it twice.
    if (!(err instanceof DbError && err.message === DB_DOWN)) logDbError("ping", err);
    return { ok: false, error: isDbDown(err) ? "unreachable" : "error" };
  }
}
