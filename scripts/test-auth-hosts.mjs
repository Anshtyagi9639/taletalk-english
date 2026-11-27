#!/usr/bin/env node
/**
 * Real Better Auth origin checks (CSRF) against a running app that pretends to be on Vercel.
 *
 *   npm run build
 *   # (MONGODB_PROXY_MODE=off: these servers only test login rules; on Vercel the DB proxy is otherwise required)
 *   # "Vercel preview" server:
 *   MONGODB_PROXY_MODE=off VERCEL=1 VERCEL_ENV=preview BETTER_AUTH_URL=https://taletalk-english.vercel.app \
 *   BETTER_AUTH_HOSTS=taletalk-english-git-dev-anshs-projects.vercel.app \
 *   BETTER_AUTH_VERCEL_PROJECT=taletalk-english BETTER_AUTH_VERCEL_TEAM=anshs-projects \
 *   VERCEL_URL=taletalk-english-a1b2c3d4e-anshs-projects.vercel.app MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test npx next start -p 3004
 *   # "Vercel without login settings" server:
 *   MONGODB_PROXY_MODE=off VERCEL=1 VERCEL_ENV=production MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test npx next start -p 3005
 *
 *   MONGODB_DB_NAME=taletalk_test node scripts/test-auth-hosts.mjs
 *
 * Requests are sent with a chosen Host and Origin header (like a browser on that site would send).
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { MongoClient } from "mongodb";
import { testDbUri } from "./test-db-uri.mjs";

const PREVIEW = process.env.BASE_PREVIEW || "http://localhost:3004";
const MISSING = process.env.BASE_MISSING || "http://localhost:3005";
const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // environment only
}
if (!/_test$/.test(env.MONGODB_DB_NAME || "")) {
  console.error('Refusing to run: MONGODB_DB_NAME must end with "_test".');
  process.exit(1);
}
const TEST_URI = testDbUri(env); // separate test-only user (never the app's MONGODB_URI)

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

let ipN = 1;
/** POST JSON with an exact Host and Origin header. */
function post(base, path, body, { host, origin, cookie } = {}) {
  const u = new URL(path, base);
  const data = JSON.stringify(body);
  const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), "x-forwarded-for": `203.0.113.${(ipN++ % 250) + 1}` };
  if (host) headers.Host = host;
  if (origin !== undefined) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json = {};
        try {
          json = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode, json, setCookie: res.headers["set-cookie"] ?? [] });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}
function get(base, path, { host, cookie } = {}) {
  const u = new URL(path, base);
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { ...(host ? { Host: host } : {}), ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      })
      .on("error", reject);
  });
}

const PROD = "taletalk-english.vercel.app";
const EXPLICIT = "taletalk-english-git-dev-anshs-projects.vercel.app";
const OWN_PREVIEW = "taletalk-english-a1b2c3d4e-anshs-projects.vercel.app";
const run = Date.now().toString(36);
let n = 0;
const newUser = () => ({ email: `h${n++}.${run}@example.test`, password: `Pass-${run}-h!`, name: "h" });

async function main() {
  // ----- allowed origins -----
  for (const [label, host] of [["production host", PROD], ["explicitly allowed Preview host (BETTER_AUTH_HOSTS)", EXPLICIT], ["this preview's own VERCEL_URL", OWN_PREVIEW]]) {
    const r = await post(PREVIEW, "/api/auth/sign-up/email", newUser(), { host, origin: `https://${host}` });
    check(`allowed: ${label}`, r.status === 200, `HTTP ${r.status} ${r.json.code ?? ""}`);
  }

  // ----- refused origins (CSRF) -----
  const refused = [
    ["unrelated *.vercel.app site", "https://evil-app.vercel.app", PROD],
    ["look-alike domain", "https://taletalk-english.vercel.app.evil.com", PROD],
    ["look-alike preview of another team", "https://taletalk-english-git-dev-attacker.vercel.app", PROD],
    ["http:// instead of https://", `http://${PROD}`, PROD],
    ["localhost (not trusted on Vercel)", "http://localhost:3004", PROD],
    ['"null" origin (sandboxed iframe / file)', "null", PROD],
    ["malformed origin", "https://", PROD],
    ["evil Host header + evil origin", "https://evil-app.vercel.app", "evil-app.vercel.app"],
  ];
  for (const [label, origin, host] of refused) {
    const r = await post(PREVIEW, "/api/auth/sign-up/email", newUser(), { host, origin });
    check(`refused: ${label}`, r.status === 403, `HTTP ${r.status} ${r.json.code ?? r.json.message ?? ""}`);
  }

  // ----- login + session + cookies still work on the production host -----
  const u = newUser();
  await post(PREVIEW, "/api/auth/sign-up/email", u, { host: PROD, origin: `https://${PROD}` });
  const login = await post(PREVIEW, "/api/auth/sign-in/email", { email: u.email, password: u.password }, { host: PROD, origin: `https://${PROD}` });
  const tokenCookie = login.setCookie.find((c) => c.includes("session_token")) ?? "";
  check("login on the production host works", login.status === 200 && Boolean(tokenCookie), `HTTP ${login.status}`);
  check("cookie stays Secure + HttpOnly + SameSite=Lax (__Secure- name)", /^__Secure-better-auth\.session_token=/.test(tokenCookie) && /HttpOnly/i.test(tokenCookie) && /Secure/.test(tokenCookie) && /SameSite=Lax/i.test(tokenCookie));
  const cookie = login.setCookie.map((c) => c.split(";")[0]).join("; ");
  const sess = await get(PREVIEW, "/api/auth/get-session", { host: PROD, cookie });
  check("session works with the cookie", /"email":"/.test(sess.text) && sess.text.includes(u.email));
  const out = await post(PREVIEW, "/api/auth/sign-out", {}, { host: PROD, origin: "https://evil-app.vercel.app", cookie });
  check("refused: sign-out from an unrelated *.vercel.app site", out.status === 403, `HTTP ${out.status}`);
  const still = await get(PREVIEW, "/api/auth/get-session", { host: PROD, cookie });
  check("…and the session is still valid after that refused request", still.text.includes(u.email));
  const wrongPw = await post(PREVIEW, "/api/auth/sign-in/email", { email: u.email, password: "wrong-password-1" }, { host: PROD, origin: `https://${PROD}` });
  check("wrong password still refused (401)", wrongPw.status === 401);

  // ----- missing configuration -----
  const miss = await post(MISSING, "/api/auth/sign-up/email", newUser(), { host: PROD, origin: `https://${PROD}` });
  check("missing BETTER_AUTH_URL on Vercel → 503 AUTH_NOT_CONFIGURED (nothing is trusted)", miss.status === 503 && miss.json.code === "AUTH_NOT_CONFIGURED", `HTTP ${miss.status} ${miss.json.code ?? ""}`);
  const missLogin = await post(MISSING, "/api/auth/sign-in/email", { email: u.email, password: u.password }, { host: PROD, origin: `https://${PROD}` });
  check("missing config: login also refused (503)", missLogin.status === 503);
  const health = await get(MISSING, "/api/health");
  check("missing config: /api/health still answers", health.status === 200 || health.status === 503, `HTTP ${health.status}`);
}

main()
  .catch((err) => check("test run finished without crashing", false, String(err?.message ?? err).slice(0, 300)))
  .finally(async () => {
    const mongo = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 10_000 });
    await mongo.connect().then(() => mongo.db(env.MONGODB_DB_NAME).dropDatabase()).catch(() => {});
    await mongo.close().catch(() => {});
    const failed = results.filter((r) => !r).length;
    console.log(`\n(test database ${env.MONGODB_DB_NAME} deleted)\n${results.length - failed}/${results.length} passed`);
    process.exitCode = failed ? 1 : 0;
  });
