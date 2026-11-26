#!/usr/bin/env node
/**
 * Unit tests for the login host allowlist (lib/auth-hosts.ts). No server, no database:
 *   node scripts/test-auth-hosts-unit.mjs
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const src = readFileSync(new URL("../lib/auth-hosts.ts", import.meta.url), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", js)(mod, mod.exports, require);
const { authHosts, cleanHost, cleanSiteUrl, isProjectPreviewHost } = mod.exports;

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL  ${name}\n      ${String(err.message).split("\n").slice(0, 6).join("\n      ")}`);
  }
}

const PROD = "https://taletalk-english.vercel.app";
const VERCEL_PROD = { VERCEL: "1", VERCEL_ENV: "production", BETTER_AUTH_URL: PROD };
const VERCEL_PREVIEW = {
  VERCEL: "1",
  VERCEL_ENV: "preview",
  BETTER_AUTH_URL: PROD,
  BETTER_AUTH_VERCEL_PROJECT: "taletalk-english",
  BETTER_AUTH_VERCEL_TEAM: "anshs-projects",
  VERCEL_URL: "taletalk-english-a1b2c3d4e-anshs-projects.vercel.app",
  VERCEL_BRANCH_URL: "taletalk-english-git-feature-x-anshs-projects.vercel.app",
};

test("production on Vercel: exactly the BETTER_AUTH_URL host, nothing else", () => {
  const r = authHosts(VERCEL_PROD);
  assert.deepEqual(r.hosts, ["taletalk-english.vercel.app"]);
  assert.equal(r.fallback, PROD);
  assert.deepEqual(r.ignored, []);
});
test("no '*.vercel.app' (or any wildcard) is ever produced", () => {
  for (const env of [VERCEL_PROD, VERCEL_PREVIEW, {}, { BETTER_AUTH_HOSTS: "*.vercel.app,*.example.com" }]) {
    const r = authHosts(env);
    assert.ok(!r.hosts.some((h) => h.includes("*") && !/^(localhost|127\.0\.0\.1):\*$/.test(h)), JSON.stringify(r.hosts));
  }
});
test("production: VERCEL_URL is NOT trusted (only previews may add their own URL)", () => {
  const r = authHosts({ ...VERCEL_PROD, VERCEL_URL: "taletalk-english-zzz-anshs-projects.vercel.app", BETTER_AUTH_VERCEL_PROJECT: "taletalk-english", BETTER_AUTH_VERCEL_TEAM: "anshs-projects" });
  assert.deepEqual(r.hosts, ["taletalk-english.vercel.app"]);
});
test("preview: this project's deployment + branch URL are trusted when project + team are set", () => {
  const r = authHosts(VERCEL_PREVIEW);
  assert.deepEqual(r.hosts, [
    "taletalk-english.vercel.app",
    "taletalk-english-a1b2c3d4e-anshs-projects.vercel.app",
    "taletalk-english-git-feature-x-anshs-projects.vercel.app",
  ]);
});
test("preview: without BETTER_AUTH_VERCEL_PROJECT/TEAM, VERCEL_URL is not trusted (and it says why)", () => {
  const r = authHosts({ ...VERCEL_PREVIEW, BETTER_AUTH_VERCEL_PROJECT: "", BETTER_AUTH_VERCEL_TEAM: "" });
  assert.deepEqual(r.hosts, ["taletalk-english.vercel.app"]);
  assert.equal(r.ignored.length, 2);
  assert.match(r.ignored[0], /VERCEL_URL \(not trusted/);
});
test("preview: a VERCEL_URL of another project / team is not trusted", () => {
  for (const url of [
    "evil-app.vercel.app",
    "taletalk-english.vercel.app.evil.com",
    "evil-taletalk-english-x-anshs-projects.vercel.app",
    "taletalk-english-x-other-team.vercel.app",
    "taletalk-english--anshs-projects.vercel.app",
    "a.taletalk-english-x-anshs-projects.vercel.app",
  ]) {
    const r = authHosts({ ...VERCEL_PREVIEW, VERCEL_URL: url, VERCEL_BRANCH_URL: "" });
    assert.ok(!r.hosts.includes(url), url);
  }
});
test("explicitly allowed Preview host via BETTER_AUTH_HOSTS (exact)", () => {
  const r = authHosts({ ...VERCEL_PROD, BETTER_AUTH_HOSTS: " taletalk-english-git-dev-anshs-projects.vercel.app , Preview.Example.com " });
  assert.deepEqual(r.hosts, ["taletalk-english.vercel.app", "taletalk-english-git-dev-anshs-projects.vercel.app", "preview.example.com"]);
});
test("malicious / malformed BETTER_AUTH_HOSTS entries are rejected", () => {
  const bad = ["*.vercel.app", "vercel.app", "https://evil.com", "evil.com/path", "evil.com:443", "user@evil.com", "evil", "-bad.com", "bad-.com", "1.2.3.4", "évil.com", "a..b.com", "*", "?.com"];
  const r = authHosts({ ...VERCEL_PROD, BETTER_AUTH_HOSTS: bad.join(",") });
  assert.deepEqual(r.hosts, ["taletalk-english.vercel.app"]);
  assert.equal(r.ignored.length, bad.length);
});
test("malformed BETTER_AUTH_URL values are rejected", () => {
  for (const url of ["http://taletalk-english.vercel.app", "ftp://x.com", "javascript:alert(1)", "https://*.vercel.app", "https://vercel.app", "https://x.com/path", "https://u:p@x.com", "https://x.com?a=1", "https://x.com:8443", "not a url", "https://localhost:3000"]) {
    assert.equal(cleanSiteUrl(url, true), null, url);
  }
  assert.deepEqual(cleanSiteUrl("https://Taletalk-English.vercel.app/", true), { origin: PROD, host: "taletalk-english.vercel.app" });
  assert.deepEqual(cleanSiteUrl("http://localhost:3000", false), { origin: "http://localhost:3000", host: "localhost:3000" });
});
test("missing configuration on Vercel → no hosts (login reports 'not set up' instead of trusting anything)", () => {
  assert.deepEqual(authHosts({ VERCEL: "1", VERCEL_ENV: "production" }).hosts, []);
  assert.deepEqual(authHosts({ VERCEL: "1", VERCEL_ENV: "production", BETTER_AUTH_URL: "https://*.vercel.app" }).hosts, []);
  assert.deepEqual(authHosts({ VERCEL: "1", VERCEL_ENV: "preview", VERCEL_URL: "taletalk-english-a-b.vercel.app" }).hosts, []);
});
test("localhost is trusted only when NOT on Vercel", () => {
  assert.deepEqual(authHosts({}).hosts, ["localhost:*", "127.0.0.1:*"]);
  assert.ok(!authHosts(VERCEL_PROD).hosts.some((h) => h.startsWith("localhost")));
  assert.ok(!authHosts({ ...VERCEL_PROD, BETTER_AUTH_HOSTS: "localhost" }).hosts.includes("localhost"));
});
test("cleanHost / isProjectPreviewHost basics", () => {
  assert.equal(cleanHost("App.Example.COM."), "app.example.com");
  assert.equal(cleanHost("vercel.app"), null);
  assert.equal(isProjectPreviewHost("taletalk-english-git-main-anshs-projects.vercel.app", "taletalk-english", "anshs-projects"), true);
  assert.equal(isProjectPreviewHost("taletalk-english-git-main-anshs-projects.vercel.app", "*", "anshs-projects"), false);
});

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
