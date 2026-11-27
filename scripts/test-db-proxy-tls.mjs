#!/usr/bin/env node
/**
 * Tests for the TLS proxy bridge (lib/db/proxy-bridge.ts) and the proxy policy (lib/db/proxy-config.ts).
 *   node scripts/test-db-proxy-tls.mjs          policy + TLS material rules, and the bridge against a local fake TLS proxy (no Atlas)
 *   node scripts/test-db-proxy-tls.mjs --live   + real connections: driver → bridge → TLS front → test SOCKS5 proxy → real Atlas
 * Needs the `openssl` command for throwaway test certificates (made in a temp folder). Prints no secrets.
 */
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash, generateKeyPairSync } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createSocks5Proxy, createTlsFront } from "./socks5-test-proxy.mjs";
import { b64, makeTestCerts, pem } from "./tls-test-certs.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
/** Loads a TypeScript module; `globals` can replace setTimeout / clearTimeout (to watch the module's timers). */
function load(file, globals = { setTimeout, clearTimeout }) {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const mod = { exports: {} };
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function("module", "exports", "require", "setTimeout", "clearTimeout", js)(mod, mod.exports, require, globals.setTimeout, globals.clearTimeout);
  return mod.exports;
}
const C = load("lib/db/proxy-config.ts");
const B = load("lib/db/proxy-bridge.ts");
const { SocksClient } = require("socks");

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

const dir = join(os.tmpdir(), `taletalk-tls-test-${process.pid}`);
let certs;
try {
  certs = makeTestCerts(dir);
} catch {
  console.log("NOT TESTED: the `openssl` command is not available, so no test certificates could be made.");
  process.exit(1);
}

const BASE = { MONGODB_PROXY_HOST: "203.0.113.10", MONGODB_PROXY_PORT: "40123", MONGODB_PROXY_USERNAME: "tt-proxy", MONGODB_PROXY_PASSWORD: "a-long-random-proxy-password-123" };
const CA = b64(certs.ca1.cert);

// ---------------------------------------------------------------------------
// Policy: required on Vercel, TLS required, never a direct fallback
// ---------------------------------------------------------------------------
await test("Vercel without proxy settings → refuse (no direct fallback)", () => {
  const r = C.proxyConfig({ VERCEL: "1" });
  assert.equal(r.mode, "invalid");
  assert.match(r.problem, /required on Vercel.*refusing to connect directly/);
});
await test("Vercel with a proxy but without TLS → refuse (proxy login would be clear text)", () => {
  const r = C.proxyConfig({ VERCEL: "1", ...BASE });
  assert.equal(r.mode, "invalid");
  assert.match(r.problem, /MONGODB_PROXY_TLS_CA/);
});
await test("Vercel with proxy + TLS CA (base64 or PEM) → proxy mode, required, TLS on", () => {
  for (const ca of [CA, pem(certs.ca1.cert), pem(certs.ca1.cert).replace(/\n/g, "\\n")]) {
    const r = C.proxyConfig({ VERCEL: "1", ...BASE, MONGODB_PROXY_TLS_CA: ca });
    assert.equal(r.mode, "proxy");
    assert.equal(r.required, true);
    assert.ok(r.tls && r.tls.ca.includes("BEGIN CERTIFICATE"));
    assert.equal(r.tls.servername, "203.0.113.10"); // default: the proxy host
  }
});
await test("MONGODB_PROXY_MODE: required everywhere / off / invalid value", () => {
  assert.match(C.proxyConfig({ MONGODB_PROXY_MODE: "required" }).problem, /required.*refusing/);
  assert.deepEqual(C.proxyConfig({ VERCEL: "1", MONGODB_PROXY_MODE: "off" }), { mode: "direct" });
  assert.equal(C.proxyConfig({ MONGODB_PROXY_MODE: "maybe" }).mode, "invalid");
});
await test("local (not Vercel): no settings → direct; plain proxy allowed (tests only)", () => {
  assert.deepEqual(C.proxyConfig({}), { mode: "direct" });
  const r = C.proxyConfig({ ...BASE });
  assert.equal(r.mode, "proxy");
  assert.equal(r.tls, null);
  assert.equal(r.required, false);
});
await test("TLS settings: bad PEM, cert without key, bad server name are refused; values never shown", () => {
  const bad = [
    { MONGODB_PROXY_TLS_CA: "not a certificate" },
    { MONGODB_PROXY_TLS_CA: CA, MONGODB_PROXY_TLS_CERT: b64(certs.clientOk.cert) },
    { MONGODB_PROXY_TLS_CA: CA, MONGODB_PROXY_TLS_KEY: b64(certs.clientOk.key) },
    { MONGODB_PROXY_TLS_CA: CA, MONGODB_PROXY_TLS_CERT: "x", MONGODB_PROXY_TLS_KEY: "y" },
    { MONGODB_PROXY_TLS_CA: CA, MONGODB_PROXY_TLS_SERVERNAME: "https://proxy.example.com" },
    { MONGODB_PROXY_TLS_SERVERNAME: "proxy.example.com" },
  ];
  for (const extra of bad) {
    const r = C.proxyConfig({ VERCEL: "1", ...BASE, ...extra });
    assert.equal(r.mode, "invalid", JSON.stringify(Object.keys(extra)));
    for (const v of [...Object.values(BASE), CA]) assert.ok(!r.problem.includes(v), "value leaked");
  }
  const ok = C.proxyConfig({ VERCEL: "1", ...BASE, MONGODB_PROXY_TLS_CA: CA, MONGODB_PROXY_TLS_CERT: b64(certs.clientOk.cert), MONGODB_PROXY_TLS_KEY: b64(certs.clientOk.key) });
  assert.equal(ok.mode, "proxy");
  assert.ok(ok.tls.cert && ok.tls.key);
});
await test("Atlas destinations come from the connection string", () => {
  assert.deepEqual(C.uriTargets("mongodb+srv://u:p@Cluster0.ABC.mongodb.net/?x=1"), { srv: "cluster0.abc.mongodb.net", hosts: [] });
  assert.deepEqual(C.uriTargets("mongodb://u:p@a.mongodb.net:27017,b.mongodb.net/db").hosts, [{ host: "a.mongodb.net", port: 27017 }, { host: "b.mongodb.net", port: 27017 }]);
});
await test("upstream TLS errors → safe categories (no host names)", () => {
  assert.equal(B.describeUpstreamError({ code: "SELF_SIGNED_CERT_IN_CHAIN" }).category, "proxy_tls");
  assert.equal(B.describeUpstreamError({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }).category, "proxy_tls");
  assert.equal(B.describeUpstreamError({ code: "CERT_HAS_EXPIRED" }).detail, "the proxy's certificate has expired");
  assert.equal(B.describeUpstreamError({ message: "tlsv13 alert certificate required" }).category, "proxy_auth_failed");
  assert.equal(B.describeUpstreamError({ code: "ECONNREFUSED" }).category, "proxy_unreachable");
  assert.equal(B.describeUpstreamError({}, true).detail, "connecting to the proxy timed out");
});

// ---------------------------------------------------------------------------
// TLS material is really parsed (crypto), not just "looks like PEM"
// ---------------------------------------------------------------------------
const brokenCert = "-----BEGIN CERTIFICATE-----\nQUFBQUFBQUFBQUFBQUFBQUFBQUFB\n-----END CERTIFICATE-----\n";
const brokenKey = "-----BEGIN PRIVATE KEY-----\nQUFBQUFBQUFBQUFBQUFBQUFBQUFB\n-----END PRIVATE KEY-----\n";
const encryptedKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "test-only-passphrase" },
}).privateKey;
const withTls = (extra) => C.proxyConfig({ VERCEL: "1", ...BASE, MONGODB_PROXY_TLS_CA: CA, ...extra });

await test("TLS material: malformed CA / leaf-as-CA / malformed cert / malformed key → invalid (no values shown)", () => {
  const cases = [
    [{ MONGODB_PROXY_TLS_CA: Buffer.from(brokenCert).toString("base64") }, /TLS_CA could not be read/],
    [{ MONGODB_PROXY_TLS_CA: b64(certs.serverIp.cert) }, /must be the CA certificate/],
    [{ MONGODB_PROXY_TLS_CERT: Buffer.from(brokenCert).toString("base64"), MONGODB_PROXY_TLS_KEY: b64(certs.clientOk.key) }, /TLS_CERT could not be read/],
    [{ MONGODB_PROXY_TLS_CERT: b64(certs.clientOk.cert), MONGODB_PROXY_TLS_KEY: Buffer.from(brokenKey).toString("base64") }, /TLS_KEY could not be read/],
  ];
  for (const [extra, re] of cases) {
    const r = withTls(extra);
    assert.equal(r.mode, "invalid");
    assert.match(r.problem, re);
    for (const v of [...Object.values(BASE), ...Object.values(extra)]) assert.ok(!r.problem.includes(v), "value leaked");
  }
});
await test("TLS material: ENCRYPTED private key → invalid (a passphrase cannot be used by the app)", () => {
  const r = withTls({ MONGODB_PROXY_TLS_CERT: b64(certs.clientOk.cert), MONGODB_PROXY_TLS_KEY: Buffer.from(encryptedKey).toString("base64") });
  assert.equal(r.mode, "invalid");
  assert.match(r.problem, /encrypted/);
});
await test("TLS material: certificate and key from DIFFERENT key pairs → invalid", () => {
  const r = withTls({ MONGODB_PROXY_TLS_CERT: b64(certs.clientOk.cert), MONGODB_PROXY_TLS_KEY: b64(certs.clientBadCa.key) });
  assert.equal(r.mode, "invalid");
  assert.match(r.problem, /do not belong together/);
});
await test("TLS material: the bridge itself refuses bad TLS material at start (safe error, no crash)", async () => {
  for (const [cert, key] of [
    [pem(certs.clientOk.cert), brokenKey],
    [pem(certs.clientOk.cert), encryptedKey],
    [pem(certs.clientOk.cert), pem(certs.clientBadCa.key)],
  ]) {
    await assert.rejects(
      B.startProxyBridge({ upstream: { host: "127.0.0.1", port: 9, tls: { ca: pem(certs.ca1.cert), servername: "127.0.0.1", cert, key } }, allowed: new Set() }),
      (e) => e instanceof B.BridgeConfigError && /MONGODB_PROXY_TLS/.test(e.message) && !e.message.includes("BEGIN"),
    );
  }
});

// ---------------------------------------------------------------------------
// Bridge behaviour with a local fake TLS SOCKS5 proxy (no Atlas needed)
// ---------------------------------------------------------------------------
const FAKE_DEST = "atlas-a.test:27017";
const FAKE_USER = "tt-local";
const FAKE_PASS = "local-test-password-123";

/** A tiny TLS SOCKS5 proxy: login + CONNECT, then hands the socket to `onPipe(socket, restBytes)`. */
async function fakeTlsSocks({ splitMethodReply = false, onPipe = (s) => s.end() } = {}) {
  const open = new Set();
  const srv = tls.createServer({ cert: pem(certs.serverIp.cert), key: pem(certs.serverIp.key) }, (s) => {
    open.add(s);
    s.on("close", () => open.delete(s));
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      for (;;) {
        if (stage === "greeting") {
          if (buf.length < 2 || buf.length < 2 + buf[1]) return;
          buf = buf.subarray(2 + buf[1]);
          stage = "auth";
          if (splitMethodReply) {
            s.write(Buffer.from([5])); // first byte alone …
            setTimeout(() => s.write(Buffer.from([2])), 60); // … the second one later (a split TCP / TLS chunk)
          } else s.write(Buffer.from([5, 2]));
        } else if (stage === "auth") {
          if (buf.length < 2) return;
          const ul = buf[1];
          if (buf.length < 3 + ul) return;
          const pl = buf[2 + ul];
          if (buf.length < 3 + ul + pl) return;
          buf = buf.subarray(3 + ul + pl);
          s.write(Buffer.from([1, 0]));
          stage = "request";
        } else if (stage === "request") {
          if (buf.length < 5 || buf.length < 7 + buf[4]) return;
          buf = buf.subarray(7 + buf[4]);
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          s.off("data", onData);
          onPipe(s, buf);
          return;
        } else return;
      }
    };
    s.on("data", onData);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    port: srv.address().port,
    close: () =>
      new Promise((r) => {
        for (const s of open) s.destroy(); // a paused socket would never see the end of the connection
        srv.close(() => r());
      }),
  };
}
const localTls = { ca: pem(certs.ca1.cert), servername: "127.0.0.1", cert: null, key: null };
const socksVia = (bridge, host = "atlas-a.test") =>
  SocksClient.createConnection({ proxy: { host: "127.0.0.1", port: bridge.port, type: 5, userId: FAKE_USER, password: FAKE_PASS }, command: "connect", destination: { host, port: 27017 }, timeout: 5000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await test("bridge: SOCKS5 method reply split over two TCP chunks → still works", async () => {
  const up = await fakeTlsSocks({ splitMethodReply: true });
  const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: up.port, tls: localTls }, allowed: new Set([FAKE_DEST]) });
  try {
    const { socket } = await socksVia(bridge);
    socket.destroy();
  } finally {
    await bridge.close();
    await up.close();
  }
});
await test("bridge: an upstream that cannot even be started → safe proxy_config problem, the process keeps running", async () => {
  const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: 70000, tls: localTls }, allowed: new Set([FAKE_DEST]) });
  try {
    const c = net.connect(bridge.port, "127.0.0.1");
    c.on("error", () => {});
    await new Promise((r) => c.on("close", r));
    assert.equal(bridge.lastProblem?.category, "proxy_config");
    assert.equal(bridge.stats.active, 0);
  } finally {
    await bridge.close();
  }
});
await test("bridge: the connect timer is cleared when the driver hangs up early (no timer left behind)", async () => {
  const silent = net.createServer((s) => s.on("error", () => {}).resume()); // accepts TCP, never answers TLS
  await new Promise((r) => silent.listen(0, "127.0.0.1", r));
  // A separate copy of the bridge whose timers we can see (unref'd timers are invisible to Node's resource list).
  const live = new Set();
  const BT = load("lib/db/proxy-bridge.ts", {
    setTimeout: (fn, ms) => {
      const t = setTimeout(() => (live.delete(t), fn()), ms);
      live.add(t);
      return t;
    },
    clearTimeout: (t) => (live.delete(t), clearTimeout(t)),
  });
  const timers = () => live.size;
  const bridge = await BT.startProxyBridge({ upstream: { host: "127.0.0.1", port: silent.address().port, tls: localTls }, allowed: new Set([FAKE_DEST]), connectTimeoutMs: 60_000 });
  try {
    const before = timers();
    const c = net.connect(bridge.port, "127.0.0.1");
    c.on("error", () => {});
    await new Promise((r) => c.on("connect", r));
    await sleep(100);
    assert.ok(timers() > before, "expected the connect timer while connecting");
    c.destroy();
    await sleep(150);
    assert.equal(timers(), before, "the connect timer was left behind after the connection ended");
    assert.equal(bridge.stats.active, 0);
  } finally {
    await bridge.close();
    await new Promise((r) => silent.close(() => r()));
  }
});
await test("bridge: setAllowed() (DNS refresh) replaces the allowed Atlas servers", async () => {
  const up = await fakeTlsSocks();
  const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: up.port, tls: localTls }, allowed: new Set([FAKE_DEST]) });
  const ask = (h) => socksVia(bridge, h).then(({ socket }) => (socket.destroy(), "allowed"), (e) => (/NotAllowed/.test(e.message) ? "refused" : `error: ${e.message}`));
  try {
    assert.equal(await ask("atlas-a.test"), "allowed");
    assert.equal(await ask("atlas-b.test"), "refused");
    bridge.setAllowed(new Set(["atlas-b.test:27017"]));
    assert.equal(await ask("atlas-b.test"), "allowed");
    assert.equal(await ask("atlas-a.test"), "refused");
  } finally {
    await bridge.close();
    await up.close();
  }
});

// Backpressure: a large transfer while the receiver does not read. Without backpressure the bridge would read
// everything into memory; with it, the sender is held back (only socket buffers fill up).
const BIG = 64 * 1024 * 1024; // 64 MB
const HELD_LIMIT = 24 * 1024 * 1024; // what may get "in flight" (kernel + stream buffers) while the receiver is paused
const pattern = Buffer.alloc(64 * 1024, 0);
for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + 7) % 251;
/**
 * A raw SOCKS5 client for the bridge that PAUSES in the same callback that reads the CONNECT reply and keeps any
 * bytes that came with it (the `socks` package leaves the socket flowing without a listener, which drops data).
 * Resolves { socket, first } with the socket paused.
 */
function rawSocks(bridge, host = "atlas-a.test") {
  return new Promise((resolve, reject) => {
    const socket = net.connect(bridge.port, "127.0.0.1");
    socket.on("error", reject);
    let buf = Buffer.alloc(0);
    let stage = "method";
    const u = Buffer.from(FAKE_USER);
    const p = Buffer.from(FAKE_PASS);
    const h = Buffer.from(host);
    socket.on("connect", () => socket.write(Buffer.from([5, 1, 2])));
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (stage === "method" && buf.length >= 2) {
        buf = buf.subarray(2);
        stage = "auth";
        socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      }
      if (stage === "auth" && buf.length >= 2) {
        if (buf[1] !== 0) return reject(new Error("login refused"));
        buf = buf.subarray(2);
        stage = "connect";
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([0x69, 0x89])])); // port 27017
      }
      if (stage === "connect" && buf.length >= 10) {
        if (buf[1] !== 0) return reject(new Error("connect refused"));
        socket.pause();
        socket.off("data", onData);
        resolve({ socket, first: buf.subarray(10) });
      }
    };
    socket.on("data", onData);
  });
}
/** Writes `total` bytes with the sender's own backpressure; `progress.sent` = bytes accepted by the socket. */
async function pump(socket, total, progress) {
  const hash = createHash("sha256");
  while (progress.sent < total && !socket.destroyed) {
    const n = Math.min(pattern.length, total - progress.sent);
    const chunk = n === pattern.length ? pattern : pattern.subarray(0, n);
    hash.update(chunk);
    progress.sent += n;
    if (!socket.write(chunk)) await new Promise((r) => socket.once("drain", r));
  }
  return hash.digest("hex");
}
/** Reads until `total` bytes arrived; returns their sha256. */
function drainAll(socket, total, first = Buffer.alloc(0)) {
  const hash = createHash("sha256");
  let got = first.length;
  hash.update(first);
  return new Promise((resolve, reject) => {
    if (got >= total) return resolve(hash.digest("hex"));
    socket.on("data", (c) => {
      hash.update(c);
      got += c.length;
      if (got >= total) resolve(hash.digest("hex"));
    });
    socket.on("close", () => got < total && reject(new Error(`closed after ${got} of ${total} bytes`)));
  });
}

await test("bridge backpressure: 64 MB proxy → driver while the driver does not read (bounded buffering, data intact)", async () => {
  const progress = { sent: 0 };
  let sentHash;
  const up = await fakeTlsSocks({ onPipe: (s) => (sentHash = pump(s, BIG, progress)) });
  const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: up.port, tls: localTls }, allowed: new Set([FAKE_DEST]) });
  try {
    const { socket, first } = await rawSocks(bridge); // paused: the "driver" is busy and reads nothing for a while
    await sleep(2000);
    const held = progress.sent;
    assert.ok(held < HELD_LIMIT, `the bridge buffered too much: ${(held / 1048576).toFixed(1)} MB accepted while the reader was paused`);
    const got = drainAll(socket, BIG, first);
    socket.resume();
    assert.equal(await got, await sentHash, "data changed on the way");
    socket.destroy();
    console.log(`      (held while paused: ${(held / 1048576).toFixed(1)} MB of 64 MB)`);
  } finally {
    await bridge.close();
    await up.close();
  }
});
await test("bridge backpressure: 64 MB driver → proxy while the proxy does not read (bounded buffering, data intact)", async () => {
  let received;
  let upSocket;
  const up = await fakeTlsSocks({
    onPipe: (s, rest) => {
      upSocket = s;
      s.pause(); // the "proxy" is slow: it reads nothing for a while
      received = drainAll(s, BIG, rest);
    },
  });
  const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: up.port, tls: localTls }, allowed: new Set([FAKE_DEST]) });
  try {
    const { socket } = await rawSocks(bridge);
    socket.resume();
    const progress = { sent: 0 };
    const sentHash = pump(socket, BIG, progress);
    await sleep(2000);
    const held = progress.sent;
    assert.ok(held < HELD_LIMIT, `the bridge buffered too much: ${(held / 1048576).toFixed(1)} MB accepted while the proxy was paused`);
    upSocket.resume();
    assert.equal(await received, await sentHash, "data changed on the way");
    socket.destroy();
    console.log(`      (held while paused: ${(held / 1048576).toFixed(1)} MB of 64 MB)`);
  } finally {
    await bridge.close();
    await up.close();
  }
});

// ---------------------------------------------------------------------------
// LIVE: driver → bridge (127.0.0.1) → TLS front → test SOCKS5 proxy → real Atlas
// ---------------------------------------------------------------------------
if (process.argv.includes("--live")) {
  const { MongoClient } = require("mongodb");
  const dns = require("node:dns").promises;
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
    console.log("NOT TESTED  LIVE (no MONGODB_URI)");
  } else {
    const t = C.uriTargets(uri);
    const srv = t.srv ? await dns.resolveSrv(`_mongodb._tcp.${t.srv}`) : t.hosts.map((h) => ({ name: h.host, port: h.port }));
    const allowed = new Set(srv.filter((r) => r.port === 27017).map((r) => `${r.name.toLowerCase()}:27017`));
    const atlasHost = [...allowed][0].split(":")[0];
    const user = "tt-test";
    const pass = `pw-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    const socks = await createSocks5Proxy({ username: user, password: pass });
    const fronts = [];
    const front = async (server, opts = {}) => {
      const f = await createTlsFront({ cert: pem(server.cert), key: pem(server.key), targetPort: socks.port, ...opts });
      fronts.push(f);
      return f;
    };
    const tlsFor = (extra = {}) => ({ ca: pem(certs.ca1.cert), servername: "127.0.0.1", cert: null, key: null, ...extra });

    /** Driver ping through a bridge. Returns { ok, e, bridge }. */
    async function viaBridge(upstream, { password = pass, connectTimeoutMs = 6000, ms = 9000 } = {}) {
      const bridge = await B.startProxyBridge({ upstream, allowed, connectTimeoutMs });
      const c = new MongoClient(uri, {
        serverSelectionTimeoutMS: ms,
        connectTimeoutMS: ms,
        proxyHost: "127.0.0.1",
        proxyPort: bridge.port,
        proxyUsername: user,
        proxyPassword: password,
        tls: true,
      });
      try {
        await c.connect();
        await c.db("admin").command({ ping: 1 });
        return { ok: true, bridge };
      } catch (e) {
        return { ok: false, e, bridge };
      } finally {
        await c.close().catch(() => {});
        await bridge.close();
      }
    }

    const good = await front(certs.serverIp);
    await test("LIVE TLS with our CA + IP certificate: ping Atlas OK (database health through the proxy)", async () => {
      const before = socks.stats.granted;
      const r = await viaBridge({ host: "127.0.0.1", port: good.port, tls: tlsFor() });
      assert.ok(r.ok, r.e && `${r.bridge.lastProblem?.category}: ${r.bridge.lastProblem?.detail}`);
      assert.ok(socks.stats.granted > before, "the SOCKS5 proxy was not used");
      assert.ok(good.stats.connections > 0, "the TLS front was not used");
    });
    await test("LIVE TLS with a DNS-name certificate (SNI + name check): OK", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: good.port, tls: tlsFor({ servername: "proxy.test" }) });
      assert.ok(r.ok, r.e && r.bridge.lastProblem?.detail);
    });
    await test("LIVE certificate from ANOTHER CA → refused (proxy_tls), nothing reaches the proxy", async () => {
      const f = await front(certs.serverWrongCa);
      const before = socks.stats.connects;
      const r = await viaBridge({ host: "127.0.0.1", port: f.port, tls: tlsFor() }, { ms: 5000 });
      assert.equal(r.ok, false);
      assert.equal(r.bridge.lastProblem?.category, "proxy_tls");
      assert.match(r.bridge.lastProblem.detail, /not signed by MONGODB_PROXY_TLS_CA/);
      assert.equal(socks.stats.connects, before, "data reached the proxy despite a bad certificate");
    });
    await test("LIVE certificate for a DIFFERENT name → refused (proxy_tls)", async () => {
      const f = await front(certs.serverOther);
      const r = await viaBridge({ host: "127.0.0.1", port: f.port, tls: tlsFor({ servername: "proxy.test" }) }, { ms: 5000 });
      assert.equal(r.ok, false);
      assert.equal(r.bridge.lastProblem?.category, "proxy_tls");
      assert.match(r.bridge.lastProblem.detail, /different name/);
    });
    await test("LIVE EXPIRED certificate → refused (proxy_tls: expired)", async () => {
      const f = await front(certs.serverExpired);
      const r = await viaBridge({ host: "127.0.0.1", port: f.port, tls: tlsFor() }, { ms: 5000 });
      assert.equal(r.ok, false);
      assert.match(r.bridge.lastProblem?.detail ?? "", /expired/);
    });
    await test("LIVE proxy port is not TLS (plain SOCKS5) → refused (proxy_tls), no clear-text login sent", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: socks.port, tls: tlsFor() }, { ms: 5000 });
      assert.equal(r.ok, false);
      assert.equal(r.bridge.lastProblem?.category, "proxy_tls");
    });
    const mtls = await front(certs.serverIp, { clientCa: pem(certs.ca1.cert), requireClientCert: true });
    await test("LIVE mutual TLS: proxy requires a client certificate, ours is accepted → OK", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: mtls.port, tls: tlsFor({ cert: pem(certs.clientOk.cert), key: pem(certs.clientOk.key) }) });
      assert.ok(r.ok, r.e && r.bridge.lastProblem?.detail);
    });
    await test("LIVE mutual TLS: no client certificate → refused (proxy_auth_failed)", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: mtls.port, tls: tlsFor() }, { ms: 5000 });
      assert.equal(r.ok, false);
      assert.equal(r.bridge.lastProblem?.category, "proxy_auth_failed", r.bridge.lastProblem?.detail);
      assert.ok(mtls.stats.tlsErrors > 0 || r.bridge.lastProblem, "the proxy did not refuse");
    });
    await test("LIVE mutual TLS: client certificate from another CA → refused", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: mtls.port, tls: tlsFor({ cert: pem(certs.clientBadCa.cert), key: pem(certs.clientBadCa.key) }) }, { ms: 5000 });
      assert.equal(r.ok, false);
    });
    await test("LIVE wrong SOCKS5 password (inside TLS) → proxy_auth_failed", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: good.port, tls: tlsFor() }, { password: "wrong-password", ms: 5000 });
      assert.equal(r.ok, false);
      assert.match(String(r.e?.message ?? "") + JSON.stringify([...(r.e?.reason?.servers?.values?.() ?? [])].map((s) => s.error?.message)), /Socks5 Authentication failed/);
    });

    // Destination rules in the bridge (our side), using a raw SOCKS5 client through the bridge.
    const bridge = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: good.port, tls: tlsFor() }, allowed });
    const askBridge = async (host, port) => {
      try {
        const { socket } = await SocksClient.createConnection({ proxy: { host: "127.0.0.1", port: bridge.port, type: 5, userId: user, password: pass }, command: "connect", destination: { host, port }, timeout: 8000 });
        socket.destroy();
        return "allowed";
      } catch (e) {
        return /NotAllowed/.test(e.message) ? "refused" : `error: ${e.message.slice(0, 60)}`;
      }
    };
    await test("LIVE bridge allows ONLY this cluster's exact Atlas servers on 27017", async () => {
      assert.equal(await askBridge(atlasHost, 27017), "allowed");
      assert.equal(await askBridge("example.com", 443), "refused");
      assert.equal(await askBridge(atlasHost, 22), "refused");
      assert.equal(await askBridge("other-cluster-shard-00-00.abcde.mongodb.net", 27017), "refused"); // another *.mongodb.net
      assert.equal(await askBridge("1.1.1.1", 27017), "refused"); // IP destination
      assert.equal(await askBridge(`${atlasHost}.evil.com`, 27017), "refused");
      assert.ok(bridge.stats.blocked >= 5);
    });
    await bridge.close();

    await test("LIVE open proxy (no password asked) → refused by the bridge", async () => {
      const open = net.createServer((c) => c.once("data", () => c.write(Buffer.from([5, 0])))); // "no auth needed"
      await new Promise((r) => open.listen(0, "127.0.0.1", r));
      const r = await viaBridge({ host: "127.0.0.1", port: open.address().port, tls: null }, { ms: 4000 });
      open.close();
      assert.equal(r.ok, false);
      assert.match(r.bridge.lastProblem?.detail ?? "", /open proxy refused/);
    });
    await test("LIVE proxy unreachable (closed port) → proxy_unreachable", async () => {
      const r = await viaBridge({ host: "127.0.0.1", port: 1, tls: tlsFor() }, { ms: 4000 });
      assert.equal(r.ok, false);
      assert.equal(r.bridge.lastProblem?.category, "proxy_unreachable");
    });
    await test("LIVE proxy accepts TCP but never answers TLS → timeout → proxy_unreachable", async () => {
      const silent = net.createServer(() => {}); // never answers
      await new Promise((r) => silent.listen(0, "127.0.0.1", r));
      const t0 = Date.now();
      const r = await viaBridge({ host: "127.0.0.1", port: silent.address().port, tls: tlsFor() }, { connectTimeoutMs: 1500, ms: 4000 });
      silent.close();
      assert.equal(r.ok, false);
      assert.match(r.bridge.lastProblem?.detail ?? "", /timed out/);
      assert.ok(Date.now() - t0 < 15000, "took too long");
    });
    await test("LIVE Atlas refuses a wrong DB password through the TLS proxy → auth_failed (Atlas reached)", async () => {
      const wrong = uri.replace(/(:\/\/[^:]+:)[^@]+@/, "$1definitely-wrong-password-xyz@");
      const bridge2 = await B.startProxyBridge({ upstream: { host: "127.0.0.1", port: good.port, tls: tlsFor() }, allowed });
      const c = new MongoClient(wrong, { serverSelectionTimeoutMS: 9000, proxyHost: "127.0.0.1", proxyPort: bridge2.port, proxyUsername: user, proxyPassword: pass, tls: true });
      let e = null;
      try {
        await c.connect();
      } catch (err) {
        e = err;
      }
      await c.close().catch(() => {});
      await bridge2.close();
      assert.ok(e && /auth|AuthenticationFailed|bad auth/i.test(e.message), e?.message?.slice(0, 80));
    });

    for (const f of fronts) await f.close();
    await socks.close();
  }
}

rmSync(dir, { recursive: true, force: true }); // throwaway test certificates
console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
