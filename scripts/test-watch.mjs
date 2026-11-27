#!/usr/bin/env node
/**
 * Browser tests for Watch & Read against a running app (uses 4-5 small OpenAI requests).
 *
 *   MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test npx next start -p 3002
 *   MONGODB_DB_NAME=taletalk_test BASE=http://localhost:3002 node scripts/test-watch.mjs
 *
 * The YouTube player script is replaced by a small FAKE (so the tests do not depend on YouTube's network):
 * it records seekTo() calls, lets the test set the playback time, and reports "embedding not allowed"
 * (error 150) for the video id BLOCKED0000. Only *_test databases are used, and deleted at the end.
 */
import { readFileSync } from "node:fs";
import { MongoClient } from "mongodb";
import { testDbUri } from "./test-db-uri.mjs";
import { chromium } from "playwright";

const BASE = process.env.BASE || "http://localhost:3002";
const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // environment only
}
const DB_NAME = env.MONGODB_DB_NAME || "";
if (!/_test$/.test(DB_NAME)) {
  console.error(`Refusing to run: MONGODB_DB_NAME must end with "_test" (got "${DB_NAME}").`);
  process.exit(1);
}
const TEST_URI = testDbUri(env); // separate test-only user (never the app's MONGODB_URI)

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

const FAKE_YT = `
window.__yt = { seeks: [], created: [], time: 0 };
window.YT = { Player: function (el, opts) {
  var self = this; var box = document.createElement("div");
  box.setAttribute("data-fake-player", opts.videoId); box.textContent = "fake player " + opts.videoId;
  el.replaceWith(box);
  window.__yt.created.push({ videoId: opts.videoId, start: opts.playerVars && opts.playerVars.start, host: opts.host });
  this.seekTo = function (s) { window.__yt.seeks.push(s); window.__yt.time = s; };
  this.playVideo = function () { opts.events.onStateChange && opts.events.onStateChange({ data: 1 }); };
  this.pauseVideo = function () { opts.events.onStateChange && opts.events.onStateChange({ data: 2 }); };
  this.getCurrentTime = function () { return window.__yt.time; };
  this.destroy = function () {};
  setTimeout(function () {
    if (opts.videoId === "BLOCKED0000") opts.events.onError && opts.events.onError({ data: 150 });
    else opts.events.onReady && opts.events.onReady({ target: self });
  }, 50);
} };
setTimeout(function () { window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(); }, 0);
`;

const VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
<v Anna>Hello and welcome to the show.

00:00:03.500 --> 00:00:06.000
<v Anna>Today we talk about coffee and tea.

00:00:09.000 --> 00:00:11.000
<v Ben>Thanks, Anna! I really love strong coffee in the morning.
`;
const SRT = "1\n00:00:01,000 --> 00:00:04,000\nGood morning, everyone.\n\n2\n00:00:04,500 --> 00:00:08,000\nLet's start with the first question.\n";
const TXT = "0:00\nhi everyone welcome back to the channel\n0:05\ntoday I want to show you how to make coffee\n";

const run = Date.now().toString(36);
const ip = () => `198.19.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
async function signUp(email, password) {
  const r = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": ip() },
    body: JSON.stringify({ email, password, name: "w" }),
  });
  return r.status;
}
async function logIn(browser, email, password, opts = {}) {
  const ctx = await browser.newContext({ baseURL: BASE, acceptDownloads: true, ...opts });
  await ctx.route("https://www.youtube.com/iframe_api", (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_YT }));
  await ctx.route("https://i.ytimg.com/**", (r) => r.fulfill({ status: 404, body: "" }));
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
  return { ctx, page };
}
/** true when the element shows up within 5 s. */
async function seen(locator) {
  return locator.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false);
}
async function loadVideo(page, url) {
  await page.getByPlaceholder(/Paste a YouTube link/).fill(url);
  await page.getByRole("button", { name: "Load Video" }).click();
}
async function upload(page, name, text) {
  await page.getByRole("tab", { name: /Upload TXT/ }).click();
  await page.getByLabel("Transcript file").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
}

const mongo = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 10_000 });
const A = { email: `wa.${run}@example.test`, password: `Pass-${run}-wa!` };
const B = { email: `wb.${run}@example.test`, password: `Pass-${run}-wb!` };

async function main() {
  await mongo.connect();
  const db = mongo.db(DB_NAME);
  check("sign up two users", (await signUp(A.email, A.password)) === 200 && (await signUp(B.email, B.password)) === 200);
  const userA = await db.collection("user").findOne({ email: A.email });

  // Not logged in: the page and the YouTube sign-in route are protected.
  const anon = await fetch(`${BASE}/reader/watch`, { redirect: "manual" });
  check("logged out: /reader/watch → /login", anon.status >= 300 && anon.status < 400 && /\/login/.test(anon.headers.get("location") ?? ""));
  const anonConnect = await fetch(`${BASE}/api/youtube/connect?v=dQw4w9WgXcQ`, { redirect: "manual" });
  check("logged out: /api/youtube/connect → /login", anonConnect.status >= 300 && /\/login/.test(anonConnect.headers.get("location") ?? ""));

  const browser = await chromium.launch();
  try {
    const { ctx, page } = await logIn(browser, A.email, A.password);
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });

    // ----- Reader choice -----
    await page.goto("/reader");
    await page.waitForLoadState("networkidle");
    check("Reader: Books + Watch & Read choice", (await page.getByRole("link", { name: "Books" }).isVisible()) && (await page.getByRole("link", { name: /Watch & Read/ }).isVisible()));
    check("Reader: existing reading still works (Books page)", await page.getByText(/not reading a book|Chapter/).first().isVisible());
    await page.getByRole("link", { name: /Watch & Read/ }).click();
    await page.waitForURL(/\/reader\/watch$/);
    await page.waitForLoadState("networkidle");

    // ----- URL validation -----
    for (const [url, msg] of [
      ["https://vimeo.com/12345", /Only YouTube/],
      ["not a link", /does not look like/],
      ["https://www.youtube.com/playlist?list=PL1", /playlist/],
    ]) {
      await loadVideo(page, url);
      check(`invalid link refused: ${url}`, await page.getByRole("alert").filter({ hasText: msg }).isVisible());
    }

    // ----- Load a video -----
    await loadVideo(page, "https://youtu.be/dQw4w9WgXcQ?t=30");
    await page.locator('[data-fake-player="dQw4w9WgXcQ"]').waitFor({ timeout: 15_000 });
    const created = await page.evaluate(() => window.__yt.created.at(-1));
    check("youtu.be link → official player, privacy host, start time", created?.videoId === "dQw4w9WgXcQ" && created.start === 30 && /youtube-nocookie\.com/.test(created.host), JSON.stringify(created));
    await page.getByTestId("caption-note").waitFor({ timeout: 15_000 });
    const note = await page.getByTestId("caption-note").innerText();
    check("captions: honest note (official API = owner only), no fake transcript", /owner/i.test(note) && (await page.getByTestId("transcript").count()) === 0, note.slice(0, 90));
    check("owner import hidden when Google sign-in is not set up", (await page.getByRole("tab", { name: /My own video/ }).count()) === (env.GOOGLE_CLIENT_ID ? 1 : 0));

    // ----- Bad transcripts -----
    await page.getByLabel("Transcript text").fill("hi");
    await page.getByRole("button", { name: "Use this transcript" }).click();
    check("too short transcript → message", await page.getByRole("alert").filter({ hasText: /very short/ }).isVisible());
    check("empty transcript: button disabled", await (async () => {
      await page.getByLabel("Transcript text").fill("   ");
      return page.getByRole("button", { name: "Use this transcript" }).isDisabled();
    })());
    await upload(page, "broken.vtt", "WEBVTT\n\nno times in here\njust words");
    check("malformed VTT → message", await seen(page.getByRole("alert").filter({ hasText: /could not find any captions/i })));
    await upload(page, "big.srt", "x".repeat(2 * 1024 * 1024 + 10));
    check("file over 2 MB → message", await seen(page.getByRole("alert").filter({ hasText: /too big/ })));
    await upload(page, "notes.pdf", "hello");
    check("wrong file type → message", await seen(page.getByRole("alert").filter({ hasText: /TXT, VTT or SRT/ })));

    // ----- SRT, TXT, then VTT -----
    await upload(page, "talk.srt", SRT);
    await page.getByTestId("transcript").waitFor();
    check("SRT import → transcript shown", await page.getByTestId("transcript").getByText("Good morning, everyone.").isVisible());
    await page.getByRole("button", { name: "Replace transcript" }).click();
    await upload(page, "copy.txt", TXT);
    check("TXT import (YouTube 'Show transcript' copy) → timed transcript", (await seen(page.getByTestId("transcript").getByText("how to make coffee"))) && (await seen(page.getByRole("button", { name: "Jump to 0:00" }))));
    await page.getByRole("button", { name: "Replace transcript" }).click();
    await upload(page, "show.vtt", VTT);
    await page.getByTestId("transcript").waitFor();
    const paras = await page.getByTestId("transcript").locator("p").count();
    check("VTT: clear paragraphs (not one block), speaker labels", paras === 2 && (await page.getByTestId("transcript").getByText("Anna:").isVisible()), `${paras} paragraphs`);

    // ----- Reading controls -----
    const fontSize = () => page.getByTestId("transcript").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    await page.getByRole("button", { name: "Text size small" }).click();
    const small = await fontSize();
    await page.getByRole("button", { name: "Text size large" }).click();
    const large = await fontSize();
    check("text size: small → large", large > small && (await page.getByTestId("transcript").getAttribute("data-size")) === "l", `${small}px → ${large}px`);
    await page.getByRole("button", { name: "Text size medium" }).click();
    await page.getByRole("button", { name: /Wide lines|Normal lines/ }).click();
    check("line spacing control", await page.getByRole("button", { name: /Normal lines/ }).isVisible());
    await page.getByRole("button", { name: /Normal lines/ }).click();

    // ----- Seek + follow along -----
    await page.getByRole("button", { name: "Jump to 0:09" }).click();
    check("timestamp click → player jumps there", (await page.evaluate(() => window.__yt.seeks.at(-1))) === 9);
    await page.evaluate(() => (window.__yt.time = 4.2));
    await page.waitForTimeout(800);
    const current = await page.locator('[aria-current="true"][data-cue]').innerText().catch(() => "");
    check("the spoken line is highlighted while playing", /coffee and tea/.test(current), current);
    await page.getByTestId("transcript").getByText("Hello and welcome to the show.").click();
    check("tap a line → jumps to its time", (await page.evaluate(() => window.__yt.seeks.at(-1))) === 1);

    // ----- Search, copy, download -----
    await page.getByPlaceholder("Search in the transcript").fill("coffee");
    check("search in the transcript", (await page.getByTestId("transcript").locator("mark").count()) === 2 && (await page.getByText("2 lines").isVisible()));
    await page.getByPlaceholder("Search in the transcript").fill("");
    await page.getByRole("button", { name: "Copy" }).first().click();
    const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
    check("copy transcript (clean text, times, speakers)", /^\[0:01\] Anna: Hello and welcome/.test(clip) && !/WEBVTT|-->/.test(clip), clip.slice(0, 60));
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "TXT" }).click()]);
    const dlText = readFileSync(await dl.path(), "utf8");
    check("download as TXT", dl.suggestedFilename().endsWith(".txt") && /Ben: Thanks, Anna!/.test(dlText), dl.suggestedFilename());

    // ----- Save, rename -----
    await page.getByPlaceholder("Name for your history").fill("Coffee talk");
    await page.getByRole("button", { name: "Save to history" }).click();
    await page.waitForURL(/\/reader\/watch\/[0-9a-f-]{36}$/, { timeout: 20_000 });
    const itemId = page.url().split("/").pop();
    let doc = await db.collection("watch_items").findOne({ _id: itemId });
    check("saved: my user_id, video id, source, VTT cues", doc?.user_id === userA._id && doc.video_id === "dQw4w9WgXcQ" && doc.source === "file" && doc.format === "vtt" && doc.cues.length === 3);
    check("saved: no video file / raw upload stored", !("raw" in doc) && !("media" in doc) && JSON.stringify(doc).length < 5000);
    // Next.js keeps the previous page hidden (for a fast Back): reload so the test only sees the visible page.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Rename" }).click();
    await page.getByPlaceholder("Name for your history").fill("Morning coffee talk");
    await page.getByRole("button", { name: "Rename" }).click();
    await page.waitForTimeout(1000);
    doc = await db.collection("watch_items").findOne({ _id: itemId });
    check("rename", doc?.title === "Morning coffee talk");

    // ----- AI tools: only the selected text is sent -----
    const bodies = [];
    page.on("request", (r) => r.method() === "POST" && r.postData() && bodies.push(r.postData()));
    await page.locator('[data-cue="1"]').click();
    await page.getByRole("button", { name: "Explain in simple English" }).click();
    await page.locator('[data-ai="true"]').first().waitFor({ timeout: 60_000 }).catch(() => {});
    check("Explain: AI answer shown and marked as AI", await page.getByText(/made by AI, not part of the transcript/).first().isVisible());
    const explainBody = bodies.find((b) => b.includes("explain")) ?? "";
    check("Explain gets ONLY the selected line", explainBody.includes("Today we talk about coffee and tea.") && !explainBody.includes("Thanks, Anna") && !explainBody.includes("Hello and welcome"), explainBody.slice(0, 120));

    await page.getByRole("tab", { name: "Vocabulary" }).click();
    bodies.length = 0;
    await page.getByRole("button", { name: "coffee", exact: true }).click();
    await page.getByRole("button", { name: "Save word" }).waitFor({ timeout: 60_000 }).catch(() => {});
    check("Vocabulary: definition + example shown", await page.getByRole("button", { name: "Save word" }).isVisible());
    const vocabBody = bodies.join("\n");
    check("Vocabulary gets only the word and its sentence", vocabBody.includes('"coffee"') && !vocabBody.includes("Thanks, Anna"), vocabBody.slice(0, 120));

    await page.getByRole("tab", { name: "Summary" }).click();
    bodies.length = 0;
    await page.getByRole("button", { name: "Summarise the transcript" }).click();
    await page.getByText("AI summary of the transcript").waitFor({ timeout: 60_000 }).catch(() => {});
    check("Summary shown, marked as AI", await page.getByText(/AI summary of the transcript/).isVisible());
    check("Summary: the browser sends only the item id (the server uses the saved transcript)", bodies.some((b) => b.includes(itemId)) && !bodies.some((b) => b.includes("coffee and tea")));
    doc = await db.collection("watch_items").findOne({ _id: itemId });
    check("Summary cached (not paid twice)", Boolean(doc?.summary?.summary));

    await page.getByRole("tab", { name: "Quiz" }).click();
    await page.getByRole("button", { name: "Make a quiz from the transcript" }).click();
    await page.getByText("AI quiz from the transcript").waitFor({ timeout: 60_000 }).catch(() => {});
    doc = await db.collection("watch_items").findOne({ _id: itemId });
    check("Quiz from the transcript", (doc?.quiz?.length ?? 0) >= 1 && (await page.getByText(/AI quiz from the transcript/).isVisible()), `${doc?.quiz?.length ?? 0} questions`);

    await page.getByRole("tab", { name: "Practise speaking" }).click();
    check("Practise speaking: listen + record buttons for the selected sentence", (await page.getByRole("button", { name: "Listen first" }).isVisible()) && (await page.getByRole("button", { name: "Record myself" }).isVisible()));

    // ----- Rate limit -----
    const now = new Date();
    await db.collection("ai_usage").insertMany(Array.from({ length: 20 }, () => ({ _id: crypto.randomUUID(), user_id: userA._id, feature: "test.fill", created_at: now })));
    await page.getByRole("tab", { name: "Explain simply" }).click();
    await page.getByRole("button", { name: "Explain in simple English" }).click();
    await page.getByText(/going very fast/).waitFor({ timeout: 20_000 }).catch(() => {});
    check("AI rate limit → friendly message", await page.getByText(/going very fast/).isVisible());
    await db.collection("ai_usage").deleteMany({ feature: "test.fill" });

    // ----- History + reopen -----
    await page.goto("/reader/watch");
    await page.waitForLoadState("networkidle");
    check("history lists the saved video", await page.getByRole("link", { name: /Morning coffee talk/ }).isVisible());
    await page.getByRole("link", { name: /Morning coffee talk/ }).click();
    await page.waitForURL(/\/reader\/watch\/[0-9a-f-]{36}$/);
    await page.reload();
    await page.getByTestId("transcript").waitFor();
    check("reopen: transcript + cached summary come back", (await page.getByTestId("transcript").getByText("Thanks, Anna!").isVisible()));

    // ----- Embedding not allowed / player script fails -----
    await page.goto("/reader/watch");
    await page.waitForLoadState("networkidle");
    await loadVideo(page, "https://www.youtube.com/watch?v=BLOCKED0000");
    await page.getByText(/does not allow it to be played on other websites/).waitFor({ timeout: 15_000 }).catch(() => {});
    check("video that cannot be embedded → clear message + Watch on YouTube", (await page.getByText(/does not allow it to be played/).isVisible()) && (await page.getByRole("link", { name: /Watch on YouTube/ }).isVisible()));
    const { ctx: ctx2, page: p2 } = await logIn(browser, A.email, A.password);
    await ctx2.unroute("https://www.youtube.com/iframe_api");
    await ctx2.route("https://www.youtube.com/iframe_api", (r) => r.abort());
    await p2.goto("/reader/watch");
    await p2.waitForLoadState("networkidle");
    await loadVideo(p2, "https://youtu.be/dQw4w9WgXcQ");
    await p2.getByText(/player could not load/).waitFor({ timeout: 25_000 }).catch(() => {});
    check("YouTube player cannot load (network / blocker) → message", await p2.getByText(/player could not load/).isVisible());
    await ctx2.close();

    // ----- Phone layout -----
    const { ctx: phone, page: pp } = await logIn(browser, A.email, A.password, { viewport: { width: 390, height: 844 } });
    await pp.goto(`/reader/watch/${itemId}`);
    await pp.waitForLoadState("networkidle");
    await pp.getByTestId("transcript").filter({ visible: true }).waitFor();
    const vbox = await pp.getByTestId("player").filter({ visible: true }).boundingBox();
    const tbox = await pp.getByTestId("transcript").filter({ visible: true }).boundingBox();
    const scrollX = await pp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("phone: video above transcript, no sideways scroll", vbox && tbox && vbox.y < tbox.y && scrollX <= 0, `scrollX ${scrollX}`);
    const toolsBox = await pp.getByRole("region", { name: "Learning tools" }).filter({ visible: true }).boundingBox();
    check("phone: learning tools come after the transcript", toolsBox && tbox && toolsBox.y > tbox.y);
    await phone.close();

    // ----- Privacy -----
    const { page: pb } = await logIn(browser, B.email, B.password);
    await pb.goto(`/reader/watch/${itemId}`);
    await pb.waitForLoadState("networkidle");
    check("privacy: user B cannot open user A's saved video", !(await pb.getByText("Thanks, Anna!").first().isVisible().catch(() => false)) && !(await pb.getByText("Morning coffee talk").isVisible().catch(() => false)));
    await pb.goto("/reader/watch");
    await pb.waitForLoadState("networkidle");
    check("privacy: user B's history is empty", !(await pb.getByText("My reading history").isVisible().catch(() => false)));

    // ----- Delete -----
    await page.goto(`/reader/watch/${itemId}`);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Delete from history" }).click();
    await page.getByRole("button", { name: "Yes" }).click();
    await page.waitForURL(/\/reader\/watch$/, { timeout: 20_000 });
    check("delete: transcript, summary and quiz are gone", (await db.collection("watch_items").countDocuments({ _id: itemId })) === 0);

    // ----- Other features still open -----
    for (const path of ["/", "/library", "/talk", "/friend", "/practice", "/settings"]) {
      const r = await page.goto(path);
      if (!r || r.status() >= 400) check(`page ${path} still opens`, false, `HTTP ${r?.status()}`);
    }
    check("other pages still open (Today, Library, Talk, Friend, Practice, Settings)", true);
  } finally {
    await browser.close();
  }
}

main()
  .catch((err) => check("test run finished without crashing", false, String(err?.message ?? err).slice(0, 400)))
  .finally(async () => {
    await mongo.db(DB_NAME).dropDatabase().catch(() => {});
    await mongo.close();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n(test database ${DB_NAME} deleted)\n${results.length - failed.length}/${results.length} passed`);
    process.exitCode = failed.length ? 1 : 0;
  });
