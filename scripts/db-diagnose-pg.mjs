#!/usr/bin/env node
/**
 * Checks YOUR PostgreSQL (Neon) connection step by step. Prints no secrets (no URL, host, user or password).
 *
 *   node scripts/db-diagnose-pg.mjs                  # uses DATABASE_URL (env or .env.local)
 *   DIAG_VAR=DATABASE_URL_UNPOOLED node scripts/db-diagnose-pg.mjs
 *
 * Steps: 1 settings · 2 DNS · 3 TCP port · 4 TLS + login + query · 5 schema (migrations) · 6 least privilege.
 * Read only: it never writes to the database. Each run wakes the Neon compute once (a few seconds of free compute).
 */
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import net from "node:net";
import pg from "pg";
import { pgConfig } from "./db-migrate.mjs";
import { checkTarget } from "./migrate-mongo-to-postgres.mjs";

const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // environment only
}

let problems = 0;
function say(ok, step, text) {
  if (ok === false) problems++;
  console.log(`${ok === null ? "INFO" : ok ? "PASS" : "FAIL"}  ${step}: ${text}`);
}
const safe = (s) => String(s ?? "").replace(/postgres(ql)?:\/\/\S+/gi, "<url>").replace(/[a-z0-9-]+(\.[a-z0-9-]+)*\.neon\.(tech|build)/gi, "<db-host>").replace(/"[^"]*"/g, '"<x>"').slice(0, 160);

async function main() {
  const name = env.DIAG_VAR || "DATABASE_URL";
  const raw = env[name]?.trim();
  if (!raw) return say(false, "1 settings", `${name} is not set. Neon → your project → Connect → copy the POOLED connection string.`);
  const c = pgConfig(raw);
  if (c.problem) return say(false, "1 settings", `${name} ${c.problem}.`);
  const url = new URL(raw);
  const mode = url.searchParams.get("sslmode") ?? "(none)";
  say(true, "1 settings", `${name} is set (${c.local ? "LOCAL test database" : c.pooled ? "pooled endpoint" : "direct endpoint"}, ${c.local ? "no TLS (database on this computer)" : `sslmode=${mode} → certificate checked`}, channel_binding=${c.enableChannelBinding ? "require" : "off"})`);
  if (!c.local && !c.pooled && name === "DATABASE_URL") say(null, "1 settings", "the app should use the POOLED string (host contains -pooler); the direct one is for migrations (DATABASE_URL_UNPOOLED).");
  if (!c.local && !c.enableChannelBinding) say(null, "1 settings", "Neon recommends channel_binding=require (copy the string from Neon again).");

  if (!c.local) {
    try {
      const a = await dns.lookup(url.hostname, { all: true });
      say(true, "2 DNS", `the database host resolves (${a.length} address${a.length === 1 ? "" : "es"})`);
    } catch (e) {
      return say(false, "2 DNS", `the host does not resolve (${e.code}). Check the host in ${name} and that the Neon project / branch still exists.`);
    }
  }
  const port = Number(url.port || 5432);
  const open = await new Promise((resolve) => {
    const s = net.connect({ host: url.hostname, port });
    const done = (ok) => (s.destroy(), resolve(ok));
    s.setTimeout(6000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
  if (!open) return say(false, "3 TCP", `port ${port} cannot be reached (firewall, VPN or no internet).`);
  say(true, "3 TCP", `port ${port} accepts connections`);

  const pool = new pg.Pool({ connectionString: c.connectionString, enableChannelBinding: c.enableChannelBinding, max: 1, connectionTimeoutMillis: 15_000 });
  try {
    const t = Date.now();
    const r = await pool.query("select current_setting('server_version') v, current_user = session_user same");
    say(true, "4 login", `${c.local ? "login" : "TLS + login"} + query OK in ${Date.now() - t} ms (PostgreSQL ${String(r.rows[0].v).split(" ")[0]}; includes a possible Neon wake-up)`);

    const missing = await checkTarget(pool);
    let applied = 0;
    try {
      applied = (await pool.query("select count(*)::int n from drizzle.__drizzle_migrations")).rows[0].n;
    } catch {
      // not migrated yet
    }
    if (missing.length) say(false, "5 schema", `${missing.length} problem(s), e.g. ${missing[0]}. Run: npm run db:migrate (with DATABASE_URL_UNPOOLED).`);
    else say(true, "5 schema", `all tables, columns and unique indexes present (${applied} migration${applied === 1 ? "" : "s"} applied)`);

    const role = (await pool.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = current_user")).rows[0];
    if (!role) say(null, "6 privilege", "could not read the role's attributes");
    else if (c.local) say(null, "6 privilege", "local test database (its built-in superuser is fine here; never used in production)");
    else if (role.rolsuper || role.rolbypassrls) say(false, "6 privilege", "the database role is a superuser / bypasses row security: use a normal role for the app.");
    else if (role.rolcreaterole) say(null, "6 privilege", "the role can create roles (Neon's owner role can). For the app, a separate role without that is safer (see docs/NEON.md).");
    else say(true, "6 privilege", "the role is not a superuser and cannot create roles");
  } catch (e) {
    say(false, "4 login", `${e.code ?? e.name}: ${safe(e.message)} — check the role, password and database name in ${name}; that the project is not suspended (free limits).`);
  } finally {
    await pool.end().catch(() => {});
  }
}

main()
  .catch((e) => say(false, "diagnostics", safe(e?.message ?? e)))
  .finally(() => {
    console.log(problems ? `\n${problems} problem(s) found.` : "\nAll checks passed.");
    process.exitCode = problems ? 1 : 0;
  });
