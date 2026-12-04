/**
 * Database error categories + redaction. Pure (no imports), so the app (PostgreSQL / Neon), the diagnostics
 * scripts and the tests use the same rules. MongoDB errors are still understood: the one-time data copy
 * (scripts/migrate-mongo-to-postgres.mjs) and the old diagnostics read from MongoDB.
 *
 * Nothing here may leak: no connection string, user name, password, host name or IP address.
 */

export type DbProblem =
  | "not_configured" // DATABASE_URL missing
  | "bad_uri" // the connection string cannot be read (or it turns TLS off)
  | "dns" // the database host does not resolve (typo, deleted project / endpoint, no DNS / internet)
  | "auth_failed" // wrong user name / password, or the role / database does not exist
  | "network_blocked" // reached the server but the connection was closed or refused
  | "timeout" // no answer at all (firewall dropping packets, no internet, very slow wake-up)
  | "tls" // TLS / certificate problem (proxy or antivirus intercepting TLS, old OpenSSL)
  | "connection_closed" // the connection was closed (server restart, compute suspended, earlier failure)
  | "quota" // Neon: the free compute hours / storage of this project are used up (suspended until next month)
  | "too_many_connections" // the database refused more connections (use the POOLED connection string)
  | "schema_missing" // a table is missing: the migrations were not run on this database (npm run db:migrate)
  // SOCKS5 proxy mode (MONGODB_PROXY_*):
  | "proxy_config" // the MONGODB_PROXY_* settings are incomplete or invalid (nothing connects)
  | "proxy_unreachable" // the proxy itself cannot be reached (VM down, wrong host/port, firewall)
  | "proxy_auth_failed" // the proxy refused MONGODB_PROXY_USERNAME / MONGODB_PROXY_PASSWORD
  | "proxy_refused" // the proxy's rules (or our bridge) do not allow this destination
  | "proxy_tls" // TLS to the proxy failed: certificate not signed by our CA, wrong name / IP, expired, not TLS
  | "unknown";

/** What to check for each problem (safe to show in logs and the diagnostics script). */
export const DB_PROBLEM_HINT: Record<DbProblem, string> = {
  not_configured: "Set DATABASE_URL (Neon → Connect → pooled connection string): .env.local locally, Vercel → Settings → Environment Variables in the cloud.",
  bad_uri: "DATABASE_URL is not a valid postgresql:// connection string, or it turns TLS off. Copy it again from Neon → Connect (no quotes, no spaces; keep sslmode=require).",
  dns: "The database host does not resolve. Check the host in DATABASE_URL, that the Neon project / branch still exists, and your DNS / internet.",
  auth_failed: "The database refused the login. Check the role, password and database name in DATABASE_URL (Neon → Roles; reset the password and copy the new string).",
  network_blocked: "The database closed the connection. Check that the Neon project is active, that port 5432 is not blocked by a firewall / VPN, and DATABASE_URL.",
  timeout: "No answer from the database. Check your internet / firewall (port 5432) and that the Neon project is not suspended.",
  tls: "TLS failed. A proxy, VPN or antivirus may be intercepting secure connections (the app never turns certificate checks off).",
  connection_closed: "The database connection was closed (restart, suspended compute, or an earlier failure); the next request reconnects. See the [db] line before this one.",
  quota: "Neon refused the connection because this project's free limits are used up (compute hours or storage). It comes back next month, or upgrade in Neon → Billing. Avoid frequent health-check pings.",
  too_many_connections: "Too many database connections. Use Neon's POOLED connection string (host contains -pooler) in DATABASE_URL.",
  schema_missing: "A database table is missing: run the migrations on this database (npm run db:migrate, with DATABASE_URL_UNPOOLED set).",
  proxy_config: "Fix the MONGODB_PROXY_* settings named in this message. HOST, PORT, USERNAME and PASSWORD go together; on Vercel the proxy AND MONGODB_PROXY_TLS_CA are required (there is no direct fallback).",
  proxy_unreachable: "The SOCKS5 proxy cannot be reached. Check that the proxy VM is running, MONGODB_PROXY_HOST / MONGODB_PROXY_PORT, and the VM's firewall (ingress rule for the proxy port).",
  proxy_auth_failed: "The SOCKS5 proxy refused the login. Check MONGODB_PROXY_USERNAME / MONGODB_PROXY_PASSWORD and the user on the proxy VM.",
  proxy_refused: "The destination was refused (by the proxy's rules or the app's Atlas allowlist). Check the proxy's destination rules (your Atlas hosts, port 27017).",
  proxy_tls: "TLS to the proxy failed. Check MONGODB_PROXY_TLS_CA (the CA that signed the proxy's certificate), MONGODB_PROXY_TLS_SERVERNAME, the certificate's dates, and that the proxy port is the TLS (stunnel) port.",
  unknown: "Unexpected database error. See the error type in the log line.",
};

/** With the proxy, "Atlas closed the connection" usually means the PROXY's IP is not in Atlas Network Access. */
export const PROXY_NETWORK_HINT =
  "The proxy reached Atlas, but Atlas closed or refused the connection. Most often the proxy's public IP is not in Atlas → Network Access (or the proxy cannot reach port 27017).";

export function hintFor(problem: DbProblem, viaProxy: boolean): string {
  if (viaProxy && (problem === "network_blocked" || problem === "timeout")) return PROXY_NETWORK_HINT;
  return DB_PROBLEM_HINT[problem];
}

type ErrLike = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  codeName?: unknown;
  cause?: unknown;
  reason?: { servers?: Map<string, { error?: unknown }> | Record<string, { error?: unknown }> } | unknown;
  errorLabels?: unknown;
};

/** All the text in an error, its causes and (for "server selection" errors) each server's last error. */
function collectText(err: unknown, depth = 0): string {
  if (!err || typeof err !== "object" || depth > 4) return err ? String(err) : "";
  const e = err as ErrLike;
  const parts = [String(e.name ?? ""), String(e.message ?? ""), String(e.codeName ?? ""), e.code !== undefined ? `code=${String(e.code)}` : ""];
  if (e.cause) parts.push(collectText(e.cause, depth + 1));
  const servers = (e.reason as ErrLike["reason"] & { servers?: unknown })?.servers;
  if (servers) {
    const list = servers instanceof Map ? [...servers.values()] : Object.values(servers as Record<string, { error?: unknown }>);
    for (const s of list) if (s?.error) parts.push(collectText(s.error, depth + 1));
  }
  return parts.join(" | ");
}

/**
 * `viaProxy`: the client uses the SOCKS5 proxy. Then a plain "connection refused / timed out" happened on the
 * way to the PROXY (the Atlas leg is reported by the proxy as "Socks5 proxy rejected connection - …").
 */
export function classifyDbError(err: unknown, ctx: { viaProxy?: boolean } = {}): DbProblem {
  if (!err) return "unknown";
  const e = err as ErrLike;
  const name = String(e.name ?? "");
  const text = collectText(err);

  if (/MONGODB_PROXY_|proxy settings/i.test(String(e.message ?? ""))) return "proxy_config";
  // PostgreSQL (node-postgres) errors: SQLSTATE codes first, then Neon's messages.
  const pgCode = typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : "";
  if (/DATABASE_URL is not set/i.test(String(e.message ?? ""))) return "not_configured";
  if (/DATABASE_URL (is not a valid|turns TLS off|must use)/i.test(String(e.message ?? ""))) return "bad_uri";
  if (/exceeded the (data transfer|compute time|storage)|compute time quota|project.*(suspended|disabled)|endpoint.*(is )?disabled/i.test(text)) return "quota";
  if (pgCode === "28P01" || pgCode === "28000" || pgCode === "3D000") return "auth_failed";
  if (pgCode === "53300" || /too many (connections|clients)|remaining connection slots/i.test(text)) return "too_many_connections";
  if (pgCode === "42P01" || pgCode === "42703") return "schema_missing";
  if (pgCode === "57P01" || pgCode === "57P02" || pgCode === "57P03" || /Connection terminated unexpectedly|terminating connection/i.test(text)) return "connection_closed";
  if (/timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(text)) return "timeout";
  if (/The server does not support SSL|channel binding|SCRAM-SHA-256-PLUS/i.test(text)) return "tls";
  if (/database is not set up|MONGODB_URI|not configured/i.test(String(e.message ?? "")) && !/mongodb(\+srv)?:\/\//i.test(String(e.message ?? ""))) {
    return "not_configured";
  }
  // SOCKS5 answers (from the `socks` package). Checked before "Authentication failed" (that is Atlas).
  if (/Socks5 Authentication failed|no accepted authentication type|unknown authentication type/i.test(text)) return "proxy_auth_failed";
  if (/Socks5 proxy rejected connection - NotAllowed/i.test(text)) return "proxy_refused";
  if (/Socks5 proxy rejected connection - (ConnectionRefused|HostUnreachable|NetworkUnreachable|TTLExpired|Failure)/i.test(text)) return "network_blocked";
  if (/Received invalid Socks5|Socks5 proxy rejected connection|Proxy connection timed out/i.test(text)) return "proxy_unreachable";
  if (ctx.viaProxy && !/Socks5/i.test(text) && /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|connect.*timed out/i.test(text) && !/querySrv|queryTxt/i.test(text)) {
    return "proxy_unreachable";
  }
  if (name === "MongoParseError" || name === "MongoInvalidArgumentError" || /Invalid scheme|URI must include hostname|Invalid connection string|URI malformed|Password contains unescaped/i.test(text)) {
    return "bad_uri";
  }
  if (name === "MongoTopologyClosedError" || /Topology is closed/i.test(String(e.message ?? ""))) return "connection_closed";
  if (e.code === 18 || e.code === 8000 || /AuthenticationFailed|bad auth|Authentication failed|auth.*failed|SCRAM/i.test(text)) return "auth_failed";
  if (/querySrv|queryTxt|ENOTFOUND|EAI_AGAIN|ENODATA|ESERVFAIL|ENOTIMP|EREFUSED.*query|getaddrinfo/i.test(text)) return "dns";
  // Atlas answers a connection from an IP that is not in its access list by closing it (often during the TLS handshake).
  if (/tlsv1 alert internal error|ssl3_read_bytes|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|connection .* closed|socket hang up|closed before|Client network socket disconnected/i.test(text)) {
    return "network_blocked";
  }
  if (/certificate|self[- ]signed|unable to verify|CERT_|SSL|TLS/i.test(text)) return "tls";
  if (/timed out|ETIMEDOUT|timeout/i.test(text) || name === "MongoServerSelectionError") return "timeout";
  return "unknown";
}

/**
 * Removes secrets from any text: the given secret values (exact), connection strings, Atlas host / SRV names,
 * IPv4 / IPv6 addresses (with ports) and "user=…" parts. Used for whole log lines (see lib/log-redaction.ts).
 */
export function redactText(text: string, secrets: (string | undefined)[] = []): string {
  let m = String(text ?? "");
  for (const s of secrets) if (s && s.length >= 4) m = m.split(s).join("<redacted>");
  return m
    .replace(/mongodb(\+srv)?:\/\/[^\s"'<>]*/gi, "mongodb$1://<redacted>")
    .replace(/postgres(ql)?:\/\/[^\s"'<>]*/gi, "postgresql://<redacted>")
    .replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.neon\.(tech|build)\b/gi, "<db-host>")
    .replace(/\b(for|of) (user|role|database) "[^"]*"/gi, '$1 $2 "<redacted>"')
    .replace(/_mongodb\._tcp\.[a-z0-9.-]+/gi, "<srv-record>")
    .replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.mongodb\.net\b/gi, "<atlas-host>")
    .replace(/\b(\d{1,3}\.){3}\d{1,3}(:\d+)?\b/g, "<ip>")
    .replace(/\[?\b[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,7}\]?(:\d+)?/gi, (s) => (s.includes("::") || s.split(":").length > 3 ? "<ip>" : s))
    .replace(/\buser(name)?[=:] *["']?[^\s"',]+/gi, "user=<redacted>");
}

/** A short error message with credentials, host names, IPs and ports removed. */
export function redactDbMessage(message: string, uri?: string): string {
  return redactText(message, [uri]).slice(0, 300);
}
