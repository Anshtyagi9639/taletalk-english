#!/usr/bin/env node
/**
 * Tests for the MongoDB SOCKS5 proxy support (lib/db/proxy-config.ts + lib/db/errors.ts).
 *   node scripts/test-db-proxy.mjs          settings rules + error categories (no network)
 *   node scripts/test-db-proxy.mjs --live   + REAL connections through a local test proxy to the real Atlas cluster
 *                                           (success, end-to-end TLS, wrong proxy password, unreachable proxy,
 *                                           destination not allowed, proxy cannot reach Atlas, wrong DB password)
 * Prints no secrets.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { createSocks5Proxy } from "./socks5-test-proxy.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
function load(file) {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const mod = { exports: {} };
  new Function("module", "exports", "require", ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(mod, mod.exports, require);
  return mod.exports;
}
const P = load("lib/db/proxy-config.ts");
const E = load("lib/db/errors.ts");

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL  ${name}\n      ${String(err.message).split("\n").slice(0, 5).join("\n      ")}`);
  }
}

const FULL = { MONGODB_PROXY_HOST: "203.0.113.10", MONGODB_PROXY_PORT: "40123", MONGODB_PROXY_USERNAME: "tt-proxy", MONGODB_PROXY_PASSWORD: "a-long-random-proxy-password-123" };

// ---------------------------------------------------------------------------
// Settings rules
// ---------------------------------------------------------------------------
await test("no proxy variables → direct connection (local development unchanged)", () => {
  assert.deepEqual(P.proxyConfig({}), { mode: "direct" });
  assert.deepEqual(P.proxyConfig({ MONGODB_PROXY_HOST: "  ", MONGODB_PROXY_PORT: "" }), { mode: "direct" });
});
await test("all four valid → proxy mode", () => {
  assert.deepEqual(P.proxyConfig(FULL), { mode: "proxy", host: "203.0.113.10", port: 40123, username: "tt-proxy", password: "a-long-random-proxy-password-123", tls: null, required: false });
  assert.equal(P.proxyConfig({ ...FULL, MONGODB_PROXY_HOST: "proxy.example.com" }).mode, "proxy");
  assert.equal(P.proxyConfig({ ...FULL, MONGODB_PROXY_HOST: "2001:db8::10" }).mode, "proxy");
});
await test("missing variables → invalid, names what is missing, never shows values", () => {
  for (const drop of P.PROXY_VARS) {
    const env = { ...FULL, [drop]: "" };
    const r = P.proxyConfig(env);
    assert.equal(r.mode, "invalid", drop);
    assert.match(r.problem, new RegExp(drop));
    for (const v of Object.values(FULL)) assert.ok(!r.problem.includes(v), `value leaked: ${r.problem}`);
  }
  assert.match(P.proxyConfig({ MONGODB_PROXY_HOST: "x.example.com" }).problem, /missing: MONGODB_PROXY_PORT, MONGODB_PROXY_USERNAME, MONGODB_PROXY_PASSWORD/);
});
await test("invalid port is refused", () => {
  for (const port of ["0", "65536", "70000", "abc", "1080x", "-1", "10 80", "1.5", "123456"]) {
    const r = P.proxyConfig({ ...FULL, MONGODB_PROXY_PORT: port });
    assert.equal(r.mode, "invalid", port);
    assert.match(r.problem, /MONGODB_PROXY_PORT/);
  }
});
await test("invalid host / credentials are refused", () => {
  for (const host of ["socks5://1.2.3.4", "1.2.3.4:1080", "user@1.2.3.4", "proxy.example.com/path", "has space.com", "-bad.com", "999.1.1.1x"]) {
    assert.equal(P.proxyConfig({ ...FULL, MONGODB_PROXY_HOST: host }).mode, "invalid", host);
  }
  assert.equal(P.proxyConfig({ ...FULL, MONGODB_PROXY_PASSWORD: "x".repeat(256) }).mode, "invalid");
  assert.equal(P.proxyConfig({ ...FULL, MONGODB_PROXY_USERNAME: "a\nb" }).mode, "invalid");
});
await test("proxy mode refuses a MONGODB_URI that turns TLS off or carries proxy options", () => {
  assert.equal(P.proxyUriProblem("mongodb+srv://u:p@c.example.mongodb.net/?retryWrites=true"), null);
  assert.match(P.proxyUriProblem("mongodb+srv://u:p@c.example.mongodb.net/?tls=false"), /TLS off/);
  assert.match(P.proxyUriProblem("mongodb://u:p@h:27017/?ssl=false"), /TLS off/);
  assert.match(P.proxyUriProblem("mongodb://u:p@h/?tlsAllowInvalidCertificates=true"), /certificate/);
  assert.match(P.proxyUriProblem("mongodb://u:p@h/?proxyHost=1.2.3.4"), /MONGODB_PROXY_/);
});

// ---------------------------------------------------------------------------
// Error categories in proxy mode
// ---------------------------------------------------------------------------
const net = (msg) => Object.assign(new Error(msg), { name: "MongoNetworkError" });
const sel = (inner) => Object.assign(new Error("Server selection timed out after 8000 ms"), { name: "MongoServerSelectionError", reason: { servers: new Map([["a:27017", { error: inner }]]) } });
await test("categories: proxy auth / refused / unreachable / Atlas behind the proxy / config", () => {
  assert.equal(E.classifyDbError(sel(net("Socks5 Authentication failed")), { viaProxy: true }), "proxy_auth_failed");
  assert.equal(E.classifyDbError(sel(net("Socks5 proxy rejected connection - NotAllowed")), { viaProxy: true }), "proxy_refused");
  assert.equal(E.classifyDbError(sel(net("Socks5 proxy rejected connection - ConnectionRefused")), { viaProxy: true }), "network_blocked");
  assert.equal(E.classifyDbError(sel(net("connect ECONNREFUSED 203.0.113.10:40123")), { viaProxy: true }), "proxy_unreachable");
  assert.equal(E.classifyDbError(sel(net("connection timed out")), { viaProxy: true }), "proxy_unreachable");
  assert.equal(E.classifyDbError(sel(net("connect ECONNREFUSED 127.0.0.1:1")), { viaProxy: false }), "network_blocked"); // direct mode unchanged
  assert.equal(E.classifyDbError(new Error("Proxy settings: incomplete proxy settings: set all four MONGODB_PROXY_* variables (missing: MONGODB_PROXY_PASSWORD).")), "proxy_config");
  assert.equal(E.classifyDbError(Object.assign(new Error("bad auth : authentication failed"), { name: "MongoServerError", code: 8000 }), { viaProxy: true }), "auth_failed");
  assert.match(E.hintFor("network_blocked", true), /proxy's public IP is not in Atlas/);
});

// ---------------------------------------------------------------------------
// LIVE: real driver → local SOCKS5 test proxy → real Atlas
// ---------------------------------------------------------------------------
if (process.argv.includes("--live")) {
  const { MongoClient } = require("mongodb");
  const env = { ...process.env };
  try {
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2];
    }
  } catch {
    // environment only
  }
  const uri = env.MONGODB_URI;
  if (!uri) {
    console.log("SKIP  LIVE tests (no MONGODB_URI)");
  } else {
    const dbPass = decodeURIComponent((uri.match(/:\/\/[^:]+:([^@]+)@/) || [])[1] ?? "");
    const user = "tt-test-user";
    const pass = `pw-${Math.random().toString(36).slice(2)}-${Date.now()}`;

    async function attempt(u, proxy, ms = 8000) {
      const c = new MongoClient(u, {
        serverSelectionTimeoutMS: ms,
        connectTimeoutMS: ms,
        proxyHost: "127.0.0.1",
        proxyPort: proxy.port,
        proxyUsername: proxy.username,
        proxyPassword: proxy.password,
        tls: true,
      });
      try {
        await c.connect();
        await c.db("admin").command({ ping: 1 });
        return { ok: true };
      } catch (e) {
        return { ok: false, e };
      } finally {
        await c.close().catch(() => {});
      }
    }

    const good = await createSocks5Proxy({ username: user, password: pass });
    await test("LIVE success: driver → SOCKS5 proxy → Atlas, ping OK", async () => {
      const r = await attempt(uri, { port: good.port, username: user, password: pass });
      assert.ok(r.ok, r.e && `${E.classifyDbError(r.e, { viaProxy: true })}: ${E.redactDbMessage(r.e.message, uri)}`);
      assert.ok(good.stats.granted > 0, "the proxy was not used");
    });
    await test("LIVE TLS stays end to end: the proxy only sees TLS records, never the DB password or MongoDB commands", () => {
      assert.ok(good.stats.firstClientBytes.length > 0, "no traffic seen");
      // TLS record header = [content type, 0x03, version]: 0x16 handshake (must come first), 0x14 change-cipher-spec,
      // 0x15 alert, 0x17 encrypted application data. A MongoDB message in plain text would start differently.
      assert.equal(good.stats.firstClientBytes[0][0], 0x16, "the first bytes are not a TLS ClientHello");
      for (const b of good.stats.firstClientBytes) assert.ok([0x14, 0x15, 0x16, 0x17].includes(b[0]) && b[1] === 0x03, `not a TLS record: ${b}`);
      const seen = good.stats.clientBytes.toString("latin1");
      if (dbPass) assert.ok(!seen.includes(dbPass), "DB password visible to the proxy");
      for (const plain of ["saslStart", "isMaster", "hello", "admin.$cmd", "SCRAM-SHA"]) assert.ok(!seen.includes(plain), `${plain} visible in plain text`);
    });
    await test("LIVE wrong proxy password → proxy_auth_failed", async () => {
      const r = await attempt(uri, { port: good.port, username: user, password: "wrong-password" }, 5000);
      assert.equal(r.ok, false);
      assert.equal(E.classifyDbError(r.e, { viaProxy: true }), "proxy_auth_failed", E.redactDbMessage(r.e.message, uri));
      assert.ok(good.stats.authFailures > 0);
    });
    await test("LIVE Atlas refuses the DB password (through the proxy) → auth_failed", async () => {
      const wrong = uri.replace(/(:\/\/[^:]+:)[^@]+@/, "$1definitely-wrong-password-xyz@");
      const r = await attempt(wrong, { port: good.port, username: user, password: pass }, 10000);
      assert.equal(r.ok, false);
      assert.equal(E.classifyDbError(r.e, { viaProxy: true }), "auth_failed", E.redactDbMessage(r.e.message, uri));
    });
    await good.close();

    await test("LIVE unreachable proxy (nothing listens) → proxy_unreachable", async () => {
      const r = await attempt(uri, { port: 1, username: user, password: pass }, 4000);
      assert.equal(r.ok, false);
      assert.equal(E.classifyDbError(r.e, { viaProxy: true }), "proxy_unreachable", E.redactDbMessage(r.e.message, uri));
    });

    const strict = await createSocks5Proxy({ username: user, password: pass, allow: () => false });
    await test("LIVE proxy rules refuse the destination → proxy_refused", async () => {
      const r = await attempt(uri, { port: strict.port, username: user, password: pass }, 5000);
      assert.equal(r.ok, false);
      assert.equal(E.classifyDbError(r.e, { viaProxy: true }), "proxy_refused", E.redactDbMessage(r.e.message, uri));
    });
    await strict.close();

    const dead = await createSocks5Proxy({ username: user, password: pass, mode: "refuse-target" });
    await test("LIVE proxy cannot reach Atlas → network_blocked (hint: proxy IP / Atlas Network Access)", async () => {
      const r = await attempt(uri, { port: dead.port, username: user, password: pass }, 5000);
      assert.equal(r.ok, false);
      const cat = E.classifyDbError(r.e, { viaProxy: true });
      assert.equal(cat, "network_blocked", E.redactDbMessage(r.e.message, uri));
      assert.match(E.hintFor(cat, true), /proxy's public IP/);
    });
    await dead.close();

    await test("LIVE redaction: no cluster host, password or proxy password in the error texts", async () => {
      const host = (uri.match(/@([^/?]+)/) || [])[1];
      const p2 = await createSocks5Proxy({ username: user, password: pass, mode: "refuse-target" });
      const r = await attempt(uri, { port: p2.port, username: user, password: pass }, 4000);
      await p2.close();
      const red = E.redactText(String(r.e?.message ?? ""), [uri, pass, user]);
      for (const s of [host, dbPass, pass, user]) if (s) assert.ok(!red.includes(s), "leak in redacted text");
    });
  }
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
