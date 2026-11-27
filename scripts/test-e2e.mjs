#!/usr/bin/env node
/**
 * End-to-end tests for login + MongoDB (runs against a running app).
 *
 *   1. npm run build
 *   2. MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test PORT=3002 npm start        (a SEPARATE test database!)
 *   3. MONGODB_DB_NAME=taletalk_test BASE=http://localhost:3002 node scripts/test-e2e.mjs
 *      Optional: BASE_DOWN=http://localhost:3003 → an app started with an unreachable MONGODB_URI
 *      Optional: AI=1 → also test Talk (2 small OpenAI requests)
 *
 * The test database is deleted at the end. The script refuses to run on a database
 * whose name does not end with "_test", so it can never touch real data.
 */
import { readFileSync } from "node:fs";
import { MongoClient } from "mongodb";
import { testDbUri } from "./test-db-uri.mjs";
import { chromium } from "playwright";
import { makeDocx, makePdf, STORY } from "./test-e2e-files.mjs";

const BASE = process.env.BASE || "http://localhost:3002";
const BASE_DOWN = process.env.BASE_DOWN || "";
const WITH_AI = process.env.AI === "1";

function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2];
    }
  } catch {
    // environment only
  }
  return env;
}
const env = loadEnv();
const DB_NAME = env.MONGODB_DB_NAME || "";
if (!/_test$/.test(DB_NAME)) {
  console.error(`Refusing to run: MONGODB_DB_NAME must end with "_test" (got "${DB_NAME}").`);
  process.exit(1);
}
const TEST_URI = testDbUri(env); // separate test-only user (never the app's MONGODB_URI)

// ---------------------------------------------------------------------------
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

const IP = `203.0.113.${Math.floor(Math.random() * 200) + 1}`; // test IP for the rate limiter
async function api(path, body, cookie = "", base = BASE, ip = IP) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", Origin: base, "x-forwarded-for": ip, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !c.endsWith("="));
  return { status: res.status, data, cookie: cookies.join("; ") };
}
const get = (path, cookie = "") => fetch(`${BASE}${path}`, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });

// ---------------------------------------------------------------------------
const mongo = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 10_000 });
const run = Date.now().toString(36);
const A = { email: `a.${run}@example.test`, password: `Pass-${run}-A!x` };
const B = { email: `b.${run}@example.test`, password: `Pass-${run}-B!x` };

async function main() {
  await mongo.connect();
  const db = mongo.db(DB_NAME);

  // ----- health + protected routes -----
  const health = await fetch(`${BASE}/api/health`).then(async (r) => ({ status: r.status, body: await r.json() }));
  check("health check: database reachable", health.status === 200 && health.body.ok, `HTTP ${health.status}, ${health.body.database?.ms ?? "?"} ms`);
  const home = await get("/");
  check("logged out: / redirects to /login", home.status >= 300 && home.status < 400 && /\/login$/.test(home.headers.get("location") ?? ""), `HTTP ${home.status}`);
  const apiNoLogin = await get("/api/books/search?q=alice");
  check("logged out: API route is protected", apiNoLogin.status >= 300 && apiNoLogin.status < 400, `HTTP ${apiNoLogin.status}`);
  const loginPage = await get("/login");
  check("logged out: /login opens", loginPage.status === 200);

  // ----- registration -----
  const signupA = await api("/api/auth/sign-up/email", { ...A, name: "a" });
  check("sign up works", signupA.status === 200 && /session_token/.test(signupA.cookie), `HTTP ${signupA.status}`);
  const dup = await api("/api/auth/sign-up/email", { ...A, name: "a" });
  check("duplicate sign up is refused", dup.status >= 400 && /USER_ALREADY_EXISTS/.test(dup.data.code ?? ""), `HTTP ${dup.status} ${dup.data.code}`);
  const dupCase = await api("/api/auth/sign-up/email", { email: A.email.toUpperCase(), password: A.password, name: "a" });
  check("duplicate sign up with CAPITAL letters is refused", dupCase.status >= 400, `HTTP ${dupCase.status} ${dupCase.data.code}`);
  const short = await api("/api/auth/sign-up/email", { email: `short.${run}@example.test`, password: "abc", name: "s" });
  check("too short password is refused", short.status === 400 && short.data.code === "PASSWORD_TOO_SHORT", `HTTP ${short.status} ${short.data.code}`);
  const badEmail = await api("/api/auth/sign-up/email", { email: "not-an-email", password: A.password, name: "x" });
  check("bad email is refused", badEmail.status === 400, `HTTP ${badEmail.status} ${badEmail.data.code}`);
  const sixth = await api("/api/auth/sign-up/email", { email: `sixth.${run}@example.test`, password: A.password, name: "x" });
  check("6th sign-up from one IP in an hour → 429 (rate limit)", sixth.status === 429, `HTTP ${sixth.status}`);

  // ----- passwords are hashed -----
  const userA = await db.collection("user").findOne({ email: A.email });
  const account = userA && (await db.collection("account").findOne({ userId: userA._id, providerId: "credential" }));
  check("user is stored with a uuid id", /^[0-9a-f-]{36}$/.test(String(userA?._id)), typeof userA?._id);
  check("password is hashed (not stored as plain text)", account && account.password !== A.password && !String(account.password).includes(A.password) && String(account.password).length > 60);
  check("only one account per email (unique index)", (await db.collection("user").countDocuments({ email: A.email })) === 1);

  // ----- login -----
  const wrong = await api("/api/auth/sign-in/email", { email: A.email, password: "wrong-password-1" });
  check("wrong password is refused", wrong.status === 401 && wrong.data.code === "INVALID_EMAIL_OR_PASSWORD", `HTTP ${wrong.status} ${wrong.data.code}`);
  const nobody = await api("/api/auth/sign-in/email", { email: `nobody.${run}@example.test`, password: "whatever-123" });
  check("unknown email gets the same answer (no account leak)", nobody.status === 401 && nobody.data.code === "INVALID_EMAIL_OR_PASSWORD");
  const loginA = await api("/api/auth/sign-in/email", A);
  check("correct password logs in", loginA.status === 200 && /session_token/.test(loginA.cookie), `HTTP ${loginA.status}`);
  const setCookie = (await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": IP },
    body: JSON.stringify(A),
  })).headers.getSetCookie().find((c) => c.includes("session_token")) ?? "";
  check("login cookie is HttpOnly + SameSite=Lax", /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie.replace(/=[^;]+/, "=…").slice(0, 120));
  const homeIn = await get("/", loginA.cookie);
  check("logged in: / opens", homeIn.status === 200, `HTTP ${homeIn.status}`);
  const session = await fetch(`${BASE}/api/auth/get-session`, { headers: { Cookie: loginA.cookie } }).then((r) => r.json());
  check("session belongs to the right user", session?.user?.email === A.email);

  // ----- CSRF: a login from another site is refused -----
  const csrf = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example", "x-forwarded-for": IP },
    body: JSON.stringify(A),
  });
  check("login from another website (Origin) is refused", csrf.status === 403, `HTTP ${csrf.status}`);

  // ----- second user -----
  // (another IP: this one already used its 5 sign-ups for the hour — that limit is tested above)
  const signupB = await api("/api/auth/sign-up/email", { ...B, name: "b" }, "", BASE, "198.51.100.9");
  check("second user can sign up", signupB.status === 200);

  // ----- browser: upload (parsed in the browser), reader, privacy -----
  const browser = await chromium.launch();
  try {
    const ctxA = await browser.newContext({ baseURL: BASE });
    const page = await ctxA.newPage();
    await page.goto("/login");
    await page.fill("#email", A.email);
    await page.fill("#password", A.password);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
    check("browser: login form works", !page.url().includes("/login"), new URL(page.url()).pathname);

    await page.goto("/library/add#upload");
    await page.waitForLoadState("networkidle"); // the upload box works after the page has loaded
    const txt = Buffer.from(`The Market Morning\n\n${STORY("Mira")}`, "utf8");
    const pdf = makePdf(STORY("Lena").split("\n\n").flatMap((p) => p.match(/.{1,80}(\s|$)/g) ?? []).map((l) => l.trim()));
    const docx = await makeDocx(STORY("Asha").split("\n\n"));
    await page.setInputFiles('input[type="file"][accept=".pdf,.epub,.docx,.txt"]', [
      { name: "market-morning.txt", mimeType: "text/plain", buffer: txt },
      { name: "lena-story.pdf", mimeType: "application/pdf", buffer: pdf },
      { name: "asha-story.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: docx },
    ]);
    const added = page.getByText(/Added · \d+ chapters?/);
    await added.nth(2).waitFor({ timeout: 90_000 }).catch(() => {});
    const addedCount = await added.count();
    const errors = await page.locator("li p.text-destructive").allTextContents();
    check("browser: TXT, PDF and DOCX upload (read in the browser)", addedCount === 3, `${addedCount}/3 added${errors.length ? `; errors: ${errors.join(" | ")}` : ""}`);

    const booksA = await db.collection("books").find({ user_id: userA._id }).toArray();
    check("uploads saved as books (no hidden half-uploads)", booksA.length === 3 && booksA.every((b) => !b.upload_pending && b.word_count > 50), `${booksA.length} books`);
    check("original files are not stored (text only)", booksA.every((b) => !("file_path" in b)));
    const chaptersA = await db.collection("chapters").countDocuments({ user_id: userA._id });
    check("chapters saved with the owner's user_id", chaptersA >= 3 && chaptersA === booksA.reduce((s, b) => s + b.chapter_count, 0), `${chaptersA} chapters`);
    const progressA = await db.collection("reading_progress").countDocuments({ user_id: userA._id, status: "want" });
    check("each new book starts in Want to read", progressA === 3);

    const txtBook = booksA.find((b) => /market/i.test(b.title)) ?? booksA[0];
    await page.goto(`/reader/${txtBook._id}/1`);
    await page.getByText(/old market/).first().waitFor({ timeout: 30_000 }).catch(() => {});
    check("browser: Reader shows my uploaded text", await page.getByText(/old market/).first().isVisible().catch(() => false));

    // Search inside my books (MongoDB text index).
    await page.goto("/library");
    check("browser: Library lists my 3 books", (await page.getByText(/market|lena|asha/i).count()) >= 3);

    // ----- user B cannot see user A's data -----
    const ctxB = await browser.newContext({ baseURL: BASE });
    const pageB = await ctxB.newPage();
    await pageB.goto("/login");
    await pageB.fill("#email", B.email);
    await pageB.fill("#password", B.password);
    await pageB.click('button[type="submit"]');
    await pageB.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
    await pageB.goto(`/library/${txtBook._id}`);
    await pageB.waitForLoadState("networkidle");
    check("privacy: user B cannot open user A's book page", !(await pageB.getByText(txtBook.title).first().isVisible().catch(() => false)));
    await pageB.goto(`/reader/${txtBook._id}/1`);
    await pageB.waitForLoadState("networkidle");
    check("privacy: user B cannot read user A's chapter", !(await pageB.getByText(/old market/).first().isVisible().catch(() => false)));
    await pageB.goto("/library");
    await pageB.waitForLoadState("networkidle");
    check("privacy: user B's library is empty", (await pageB.getByText(/market morning|lena|asha/i).count()) === 0);
    check("privacy: user B has no books in the database", (await db.collection("books").countDocuments({ user_id: (await db.collection("user").findOne({ email: B.email }))?._id })) === 0);

    // ----- bad / old cookie: no redirect loop -----
    const ctxBad = await browser.newContext({ baseURL: BASE });
    await ctxBad.addCookies([{ name: "better-auth.session_token", value: "fake.token", url: BASE }]);
    const pageBad = await ctxBad.newPage();
    await pageBad.goto("/library");
    await pageBad.waitForURL(/\/login/, { timeout: 20_000 }).catch(() => {});
    check("fake login cookie → back to /login (cookie cleared, no loop)", new URL(pageBad.url()).pathname === "/login", new URL(pageBad.url()).pathname);

    // ----- Talk saves the conversation (uses 2 small OpenAI requests) -----
    if (WITH_AI) {
      await page.goto("/talk");
      await page.getByText("Today's topic").click();
      await page.waitForURL(/\/talk\/[0-9a-f-]{36}/, { timeout: 60_000 });
      await page.waitForLoadState("networkidle");
      await page.getByLabel("Your message").fill("Yesterday I goed to the market and buyed some apple.");
      await page.getByRole("button", { name: "Send" }).click();
      let conv = null;
      for (let i = 0; i < 90 && (conv?.messages?.length ?? 0) < 3; i++) {
        await page.waitForTimeout(1000);
        conv = await db.collection("conversations").findOne({ user_id: userA._id }, { sort: { created_at: -1 } });
      }
      check("Talk: conversation saved (Alex hello + my message + reply)", (conv?.messages?.length ?? 0) >= 3, `${conv?.messages?.length ?? 0} messages`);
      const mistakes = await db.collection("mistakes").countDocuments({ user_id: userA._id, source_feature: "talk" });
      check("Talk: my mistakes saved to my notebook", mistakes >= 1, `${mistakes} mistakes`);
      const usage = await db.collection("ai_usage").countDocuments({ user_id: userA._id });
      check("AI usage is counted per user (rate limit)", usage >= 2, `${usage} rows`);
    }

    // ----- sign out -----
    await page.goto("/settings");
    await page.waitForLoadState("networkidle");
    await page.locator('form[action="/auth/signout"] button:visible').first().click();
    await page.waitForURL(/\/login/, { timeout: 20_000 });
    check("browser: Log out works", new URL(page.url()).pathname === "/login");
  } finally {
    await browser.close();
  }

  // Old cookie after sign-out: the session is gone from the database.
  const out = await fetch(`${BASE}/auth/signout`, { method: "POST", redirect: "manual", headers: { Cookie: loginA.cookie, Origin: BASE } });
  const tokenOnly = loginA.cookie.split("; ").filter((c) => c.includes("session_token")).join("; ");
  const after = await fetch(`${BASE}/api/auth/get-session`, { headers: { Cookie: tokenOnly } }).then((r) => r.json());
  check("after log out, the old session cookie no longer works", out.status === 303 && !after?.user, `HTTP ${out.status}`);

  // ----- brute force: 5 wrong logins a minute per IP -----
  const statuses = [];
  const freshIp = "192.0.2.77"; // an IP that has not logged in yet
  for (let i = 0; i < 7; i++) statuses.push((await api("/api/auth/sign-in/email", { email: B.email, password: `wrong-${i}-xxxx` }, "", BASE, freshIp)).status);
  check("too many wrong logins → 429 (first 401s, then blocked)", statuses[0] === 401 && statuses.at(-1) === 429, statuses.join(","));

  // ----- indexes -----
  const idx = async (c) => (await db.collection(c).indexes().catch(() => [])).map((i) => i.name);
  const books = await idx("books");
  const chapters = await idx("chapters");
  const words = await idx("saved_words");
  check("indexes created (books, chapters text search, unique words)", books.includes("user_created") && chapters.includes("user_text") && words.includes("user_word_unique"), `${books.length + chapters.length + words.length} indexes`);

  // ----- database down (optional second app instance) -----
  if (BASE_DOWN) {
    const h = await fetch(`${BASE_DOWN}/api/health`).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    check("DB down: health says 503 unreachable", h.status === 503 && h.body.database?.error === "unreachable", `HTTP ${h.status}`);
    const t = Date.now();
    const l = await api("/api/auth/sign-in/email", A, "", BASE_DOWN);
    check("DB down: login answers 503 DB_DOWN (friendly message), not a hang", l.status === 503 && l.data.code === "DB_DOWN" && Date.now() - t < 20_000, `HTTP ${l.status} ${l.data.code} in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    const s = await api("/api/auth/sign-up/email", { email: `down.${run}@example.test`, password: "Password-123", name: "d" }, "", BASE_DOWN);
    check("DB down: sign up answers 503 DB_DOWN", s.status === 503 && s.data.code === "DB_DOWN", `HTTP ${s.status} ${s.data.code}`);
  }
}

main()
  .catch((err) => check("test run finished without crashing", false, String(err?.message ?? err).replaceAll(TEST_URI, "<uri>").slice(0, 300)))
  .finally(async () => {
    try {
      await mongo.db(DB_NAME).dropDatabase(); // only ever a *_test database (checked at the top)
      console.log(`\n(test database ${DB_NAME} deleted)`);
    } catch {
      // ignore
    }
    await mongo.close();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exitCode = failed.length ? 1 : 0;
  });
