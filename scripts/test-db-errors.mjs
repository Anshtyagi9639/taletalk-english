#!/usr/bin/env node
/**
 * Tests for database error categories + redaction (lib/db/errors.ts).
 *   node scripts/test-db-errors.mjs          synthetic errors only (no network)
 *   node scripts/test-db-errors.mjs --live   + REAL driver errors: wrong password against the real cluster
 *                                            (one failed login), unknown host, refused port, timeout
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const src = readFileSync(new URL("../lib/db/errors.ts", import.meta.url), "utf8");
const mod = { exports: {} };
new Function("module", "exports", "require", ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(mod, mod.exports, require);
const { classifyDbError, redactDbMessage } = mod.exports;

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
const err = (name, message, extra = {}) => Object.assign(new Error(message), { name, ...extra });
const selection = (serverErrors) =>
  err("MongoServerSelectionError", "Server selection timed out after 5000 ms", {
    reason: { servers: new Map(serverErrors.map((e, i) => [`ac-x-shard-00-0${i}.abc123.mongodb.net:27017`, { error: e }])) },
  });

// ---------------------------------------------------------------------------
await test("missing env → not_configured", () => {
  assert.equal(classifyDbError(err("DbError", "The database is not set up yet: add MONGODB_URI and MONGODB_DB_NAME, then restart the app.")), "not_configured");
});
await test("bad connection string → bad_uri", () => {
  assert.equal(classifyDbError(err("MongoParseError", 'Invalid scheme, expected connection string to start with "mongodb://" or "mongodb+srv://"')), "bad_uri");
  assert.equal(classifyDbError(err("MongoParseError", "Password contains unescaped characters")), "bad_uri");
});
await test("wrong user/password → auth_failed", () => {
  assert.equal(classifyDbError(err("MongoServerError", "bad auth : authentication failed", { code: 8000, codeName: "AtlasError" })), "auth_failed");
  assert.equal(classifyDbError(err("MongoServerError", "Authentication failed.", { code: 18, codeName: "AuthenticationFailed" })), "auth_failed");
});
await test("cluster name does not resolve → dns", () => {
  assert.equal(classifyDbError(err("Error", "querySrv ENOTFOUND _mongodb._tcp.cluster0.abc123.mongodb.net", { code: "ENOTFOUND" })), "dns");
  assert.equal(classifyDbError(err("Error", "querySrv ECONNREFUSED _mongodb._tcp.cluster0.abc123.mongodb.net")), "dns");
});
await test("IP not in Atlas Network Access (TLS alert / connection closed) → network_blocked", () => {
  assert.equal(classifyDbError(selection([err("MongoNetworkError", "C0B7:error:0A000438:SSL routines:ssl3_read_bytes:tlsv1 alert internal error")])), "network_blocked");
  assert.equal(classifyDbError(selection([err("MongoNetworkError", "connection <monitor> to 203.0.113.9:27017 closed")])), "network_blocked");
  assert.equal(classifyDbError(selection([err("MongoNetworkError", "read ECONNRESET")])), "network_blocked");
});
await test("no answer at all → timeout", () => {
  assert.equal(classifyDbError(selection([])), "timeout");
  assert.equal(classifyDbError(selection([err("MongoNetworkTimeoutError", "connection timed out")])), "timeout");
});
await test("certificate problem → tls", () => {
  assert.equal(classifyDbError(selection([err("MongoNetworkError", "self-signed certificate in certificate chain")])), "tls");
});
await test("client closed after an earlier failure → connection_closed", () => {
  assert.equal(classifyDbError(err("MongoTopologyClosedError", "Topology is closed")), "connection_closed");
});
await test("whole log line redaction (library error dumps): hosts, IPs, secret values gone; times kept", () => {
  const dump = `2026-11-26T09:28:40.933Z WARN [Better Auth]: Could not create index. MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:1
    servers: Map(1) { 'ac-abc-shard-00-01.xyz987.mongodb.net:27017' => [ServerDescription] }, key sk-proj-ABCDEFGH12345678 [cause]: Error: connect ECONNREFUSED [2001:db8::7]:27017`;
  const out = mod.exports.redactText(dump, ["sk-proj-ABCDEFGH12345678"]);
  for (const leak of ["127.0.0.1", "xyz987", "mongodb.net", "sk-proj-ABCDEFGH", "2001:db8"]) assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  assert.ok(out.includes("09:28:40.933Z"), "timestamp was mangled");
  assert.ok(out.includes("ECONNREFUSED") && out.includes("[Better Auth]"), "useful text was removed");
});
await test("redaction: no URI, user, password, host, SRV name or IP survives", () => {
  const uri = "mongodb+srv://alice:S3cr3t%40pw@cluster0.abc123.mongodb.net/?retryWrites=true";
  const msg = `failed ${uri} querySrv ENOTFOUND _mongodb._tcp.cluster0.abc123.mongodb.net to ac-x-shard-00-01.abc123.mongodb.net:27017 at 203.0.113.9:27017 [2001:db8::1]:27017 user: alice`;
  const out = redactDbMessage(msg, uri);
  for (const secret of ["alice", "S3cr3t", "abc123", "cluster0", "203.0.113.9", "2001:db8", "mongodb.net"]) assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  assert.ok(out.length <= 300);
});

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
  async function realError(uri, ms = 5000) {
    const c = new MongoClient(uri, { serverSelectionTimeoutMS: ms, connectTimeoutMS: ms });
    try {
      await c.connect();
      await c.db("admin").command({ ping: 1 });
      return null;
    } catch (e) {
      return e;
    } finally {
      await c.close().catch(() => {});
    }
  }
  const check = async (name, uri, expected, ms) => {
    await test(`LIVE ${name} → ${expected}`, async () => {
      const e = await realError(uri, ms);
      assert.ok(e, "expected an error");
      const got = classifyDbError(e);
      const red = redactDbMessage(e.message, uri);
      assert.equal(got, expected, `${e.name}: ${red}`);
      if (env.MONGODB_URI) {
        const host = (env.MONGODB_URI.match(/@([^/?]+)/) || [])[1];
        if (host) assert.ok(!red.includes(host), "cluster host leaked");
      }
    });
  };
  if (env.MONGODB_URI?.includes("@")) {
    // Same cluster, wrong password (built in memory, never printed).
    const wrong = env.MONGODB_URI.replace(/(:\/\/[^:]+:)[^@]+@/, "$1definitely-wrong-password-xyz@");
    await check("real cluster, wrong password", wrong, "auth_failed", 10000);
  } else console.log("SKIP  LIVE wrong password (no MONGODB_URI in .env.local)");
  await check("unknown cluster name", "mongodb+srv://u:p@no-such-cluster-taletalk-test.mongodb.net/", "dns", 5000);
  await check("nothing listens on the port", "mongodb://u:p@127.0.0.1:1/?directConnection=true", "network_blocked", 3000);
  await check("address that never answers", "mongodb://u:p@10.255.255.1:27017/?directConnection=true", "timeout", 3000);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
