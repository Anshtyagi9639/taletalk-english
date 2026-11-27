#!/usr/bin/env node
/**
 * Database connection diagnostics (local, read-only). Prints NO secrets: no connection string,
 * user name, password, host names or server IPs — only counts, categories and hints.
 *
 *   node scripts/db-diagnose.mjs              (reads .env.local, never changes it)
 *   node scripts/db-diagnose.mjs --public-ip  (also shows THIS computer's public IP, asked from api.ipify.org)
 *
 * Steps: 1 settings → 1b proxy settings → 2 DNS → 3 TCP (direct: Atlas port 27017; proxy: the proxy + a SOCKS5
 * login and connection to Atlas) → 4 login + ping → 5 the user's roles (least privilege).
 * Proxy mode is used when all four MONGODB_PROXY_* variables are set (in .env.local or the environment).
 * Exit code 0 = everything OK, 1 = a problem was found.
 */
import dns from "node:dns/promises";
import net from "node:net";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { MongoClient } = require("mongodb");
const ts = require("typescript");

// Same rules as the app (lib/db/errors.ts, lib/db/proxy-config.ts).
function load(file) {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const mod = { exports: {} };
  new Function("module", "exports", "require", ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText)(mod, mod.exports, require);
  return mod.exports;
}
const { classifyDbError, DB_PROBLEM_HINT, hintFor, redactText } = load("lib/db/errors.ts");
const { proxyConfig, proxyUriProblem } = load("lib/db/proxy-config.ts");
const { startProxyBridge } = load("lib/db/proxy-bridge.ts");

const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // no .env.local: environment only
}

let problems = 0;
const say = (ok, step, text) => {
  if (ok === false) problems++;
  console.log(`${ok === true ? "PASS" : ok === false ? "FAIL" : "INFO"}  ${step}: ${text}`);
};

async function main() {
  // 1. Settings -------------------------------------------------------------
  const uri = (env.MONGODB_URI ?? "").trim();
  const dbName = (env.MONGODB_DB_NAME ?? "").trim();
  if (!uri || !dbName) {
    say(false, "1 settings", `missing ${[!uri && "MONGODB_URI", !dbName && "MONGODB_DB_NAME"].filter(Boolean).join(" and ")}. ${DB_PROBLEM_HINT.not_configured}`);
    return;
  }
  if (/^["']|["']$/.test(uri)) say(false, "1 settings", "MONGODB_URI has quotes around it. Remove them.");
  const m = uri.match(/^(mongodb(?:\+srv)?):\/\/(?:([^:@/]+)(?::([^@/]*))?@)?([^/?]+)(\/[^?]*)?(\?.*)?$/);
  if (!m) {
    say(false, "1 settings", `MONGODB_URI is not a valid connection string. ${DB_PROBLEM_HINT.bad_uri}`);
    return;
  }
  const [, scheme, user, pass, hosts, , query] = m;
  say(true, "1 settings", `MONGODB_URI is set (${scheme}, user ${user ? "yes" : "NO"}, password ${pass ? "yes" : "NO"}, options ${query ? "yes" : "no"}); MONGODB_DB_NAME is set (${dbName.length} chars)`);
  if (!user || !pass) say(false, "1 settings", "the connection string has no user name or password.");
  if (pass && /[@:/?#[\]]/.test(decodeURIComponentSafe(pass)) && decodeURIComponentSafe(pass) === pass) {
    say(false, "1 settings", "the password has special characters that are not URL-encoded (e.g. @ must be %40).");
  }

  // 1b. Proxy settings (MONGODB_PROXY_*: all four, or none) ---------------------
  const proxy = proxyConfig(env);
  const secrets = [uri, ...(proxy.mode === "proxy" ? [proxy.host, proxy.username, proxy.password] : [])];
  const safe = (msg) => redactText(String(msg ?? ""), secrets).slice(0, 160);
  if (proxy.mode === "invalid") {
    say(false, "1b proxy", `${proxy.problem}. ${DB_PROBLEM_HINT.proxy_config}`);
    return;
  }
  if (proxy.mode === "proxy") {
    const uriProblem = proxyUriProblem(uri);
    if (uriProblem) {
      say(false, "1b proxy", uriProblem);
      return;
    }
    say(true, "1b proxy", `SOCKS5 proxy mode (${proxy.tls ? (proxy.tls.cert ? "TLS + client certificate" : "TLS") : "NO TLS — local tests only"}${proxy.required ? ", required" : ""}): all MONGODB_PROXY_* settings are valid (port ${proxy.port}); TLS to Atlas is forced on`);
  } else {
    say(null, "1b proxy", "no MONGODB_PROXY_* variables: direct connection (normal for local development)");
  }

  // 2. DNS -------------------------------------------------------------------
  let targets = [];
  if (scheme === "mongodb+srv") {
    try {
      const srv = await dns.resolveSrv(`_mongodb._tcp.${hosts}`);
      targets = srv.map((r) => ({ host: r.name, port: r.port }));
      say(true, "2 DNS", `the cluster address resolves (${srv.length} servers)`);
    } catch (err) {
      say(false, "2 DNS", `the cluster address does not resolve (${err.code ?? "error"}). ${DB_PROBLEM_HINT.dns}`);
      return;
    }
  } else {
    targets = hosts.split(",").map((h) => ({ host: h.split(":")[0], port: Number(h.split(":")[1] ?? 27017) }));
    say(null, "2 DNS", `${targets.length} host(s) in the connection string (no SRV lookup)`);
  }

  // 3. TCP (proxy mode: the proxy, then TLS + SOCKS5 login + connection to one Atlas server, through
  //    the SAME bridge the app uses: certificate checks, exact-Atlas-destination rules) --------------
  let bridge = null;
  if (proxy.mode === "proxy") {
    const proxyOpen = await new Promise((resolve) => {
      const s = net.connect({ host: proxy.host, port: proxy.port });
      const done = (ok) => {
        s.destroy();
        resolve(ok);
      };
      s.setTimeout(5000, () => done(false));
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
    });
    say(proxyOpen, "3 proxy TCP", proxyOpen ? "the proxy accepts connections on its port" : `the proxy cannot be reached. ${DB_PROBLEM_HINT.proxy_unreachable}`);
    if (!proxyOpen) return;
    const allowed = new Set(targets.filter((t) => t.port === 27017).map((t) => `${t.host.toLowerCase()}:27017`));
    bridge = await startProxyBridge({ upstream: { host: proxy.host, port: proxy.port, tls: proxy.tls }, allowed });
    try {
      const { SocksClient } = require("socks");
      const t = targets[0];
      const { socket } = await SocksClient.createConnection({
        proxy: { host: "127.0.0.1", port: bridge.port, type: 5, userId: proxy.username, password: proxy.password },
        command: "connect",
        destination: { host: t.host, port: t.port },
        timeout: 10000,
      });
      socket.destroy();
      say(true, "3 proxy SOCKS5", `${proxy.tls ? `TLS to the proxy OK (certificate checked${proxy.tls.cert ? ", client certificate accepted" : ""}), ` : ""}proxy login OK, and the proxy reached an Atlas server on port 27017`);
    } catch (err) {
      const fromBridge = bridge.lastProblem;
      const problem = fromBridge?.category ?? classifyDbError(err, { viaProxy: true });
      say(false, "3 proxy SOCKS5", `${problem}: ${fromBridge ? `${fromBridge.detail}. ` : ""}${hintFor(problem, true)}${fromBridge ? "" : ` (${safe(err.message)})`}`);
      await bridge.close();
      return;
    }
  }
  const reach = proxy.mode === "proxy" ? [] : await Promise.all(
    targets.map(
      (t) =>
        new Promise((resolve) => {
          const s = net.connect({ host: t.host, port: t.port });
          const done = (ok) => {
            s.destroy();
            resolve(ok);
          };
          s.setTimeout(5000, () => done(false));
          s.once("connect", () => done(true));
          s.once("error", () => done(false));
        }),
    ),
  );
  if (proxy.mode !== "proxy") {
    const open = reach.filter(Boolean).length;
    say(open > 0, "3 TCP 27017", `${open} of ${targets.length} servers accept a connection on their port${open === 0 ? " — a firewall, VPN or network blocks port 27017 (Atlas cannot be reached at all)" : ""}`);
    if (open > 0) say(null, "3 TCP 27017", "note: an open port does not prove this IP is allowed in Atlas (Atlas may close the connection later); step 4 checks that");
  }

  // 4. Login + ping -------------------------------------------------------------
  const viaProxy = proxy.mode === "proxy";
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: viaProxy ? 10000 : 8000,
    connectTimeoutMS: viaProxy ? 10000 : 8000,
    appName: "taletalk-diagnose",
    ...(viaProxy ? { proxyHost: "127.0.0.1", proxyPort: bridge.port, proxyUsername: proxy.username, proxyPassword: proxy.password, tls: true } : {}),
  });
  try {
    const t = Date.now();
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    say(true, "4 login + ping", `connected and ping OK in ${Date.now() - t} ms (${viaProxy ? "via the proxy: the PROXY's IP is allowed" : "this IP is allowed"} in Atlas Network Access)`);

    // 5. Least privilege ---------------------------------------------------------
    const st = await client.db("admin").command({ connectionStatus: 1 });
    const roles = st.authInfo?.authenticatedUserRoles ?? [];
    const list = roles.map((r) => `${r.role}@${r.db}`).join(", ") || "(none)";
    const onlyRw = roles.length > 0 && roles.every((r) => (r.role === "readWrite" || r.role === "read") && r.db === dbName) && roles.some((r) => r.role === "readWrite");
    say(onlyRw, "5 least privilege", onlyRw ? `the app user has only ${list}` : `the app user has ${list} — it should have ONLY readWrite@${dbName}. Create a dedicated user in Atlas → Database Access.`);
  } catch (err) {
    const problem = classifyDbError(err, { viaProxy });
    say(false, "4 login + ping", `${problem}: ${hintFor(problem, viaProxy)} (${err.name ?? "Error"}: ${safe(err.message)})`);
  } finally {
    await client.close().catch(() => {});
    await bridge?.close();
  }

  // Optional: this computer's public IP (what Atlas sees). Contacts api.ipify.org.
  if (process.argv.includes("--public-ip")) {
    try {
      const ip = (await (await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(8000) })).text()).trim();
      say(null, "public IP", `${ip} — this is the address to add in Atlas → Network Access for THIS computer`);
    } catch {
      say(null, "public IP", "could not check (offline?). In PowerShell: (Invoke-RestMethod https://api.ipify.org)");
    }
  }
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

main()
  .catch((err) => say(false, "diagnostics", redactText(String(err?.message ?? err), [env.MONGODB_URI, env.MONGODB_PROXY_PASSWORD, env.MONGODB_PROXY_USERNAME, env.MONGODB_PROXY_HOST]).slice(0, 160)))
  .finally(() => {
    console.log(problems ? `\n${problems} problem(s) found.` : "\nNo problems found.");
    process.exitCode = problems ? 1 : 0;
  });
