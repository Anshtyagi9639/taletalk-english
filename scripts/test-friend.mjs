#!/usr/bin/env node
/**
 * Tests for "Talk to a Friend" against a running app (uses about 10 small OpenAI requests).
 *
 *   MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test npx next start -p 3002
 *   MONGODB_DB_NAME=taletalk_test BASE=http://localhost:3002 node scripts/test-friend.mjs
 *
 * Voice: the browser in this test has no real microphone or speaker, so a FAKE speech engine is
 * injected (it "hears" a sentence we give it, and records what the app says aloud). This tests the
 * app's voice loop (states, speak → listen again, stop, permission denied), not real recognition quality.
 * The test database is deleted at the end; the script only runs on a "*_test" database.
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

/** Fake speech engine for the browser (see top of file). */
const FAKE_VOICE = () => {
  window.__spoken = [];
  window.__cancels = 0;
  window.__recStarts = 0;
  window.__sayQueue = [];
  window.__holdSpeech = false;
  window.__micDenied = false;
  const synth = window.speechSynthesis;
  synth.speak = (u) => {
    window.__spoken.push(u.text);
    if (!window.__holdSpeech) setTimeout(() => u.onend?.(new Event("end")), 80);
  };
  synth.cancel = () => {
    window.__cancels++;
  };
  class FakeRecognition {
    start() {
      window.__recStarts++;
      const text = window.__sayQueue.shift();
      setTimeout(() => {
        if (window.__micDenied) {
          this.onerror?.({ error: "not-allowed" });
          this.onend?.();
          return;
        }
        if (text) {
          const r = Object.assign([{ transcript: text }], { isFinal: true });
          this.onresult?.({ resultIndex: 0, results: [r] });
        }
        this.onend?.();
      }, 250);
    }
    stop() {}
    abort() {}
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
};

const run = Date.now().toString(36);
const ip = () => `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
async function signUp(email, password) {
  const res = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": ip() },
    body: JSON.stringify({ email, password, name: email.split("@")[0] }),
  });
  return res.status;
}
async function logIn(browser, email, password) {
  const ctx = await browser.newContext({ baseURL: BASE });
  await ctx.addInitScript(FAKE_VOICE);
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
  return page;
}
/** Waits until the chat in the database has at least `n` messages. */
async function waitMessages(db, id, n, seconds = 90) {
  let doc = null;
  for (let i = 0; i < seconds; i++) {
    doc = await db.collection("friend_chats").findOne({ _id: id });
    if ((doc?.messages?.length ?? 0) >= n) return doc;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return doc;
}

const mongo = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 10_000 });
const A = { email: `fa.${run}@example.test`, password: `Pass-${run}-fa!` };
const B = { email: `fb.${run}@example.test`, password: `Pass-${run}-fb!` };

async function main() {
  await mongo.connect();
  const db = mongo.db(DB_NAME);
  check("sign up two test users", (await signUp(A.email, A.password)) === 200 && (await signUp(B.email, B.password)) === 200);
  const userA = await db.collection("user").findOne({ email: A.email });

  const browser = await chromium.launch();
  try {
    const page = await logIn(browser, A.email, A.password);

    // ----- the page and the menu -----
    await page.goto("/friend");
    await page.waitForLoadState("networkidle");
    check("/friend opens with Start Talking", await page.getByRole("button", { name: "Start Talking" }).isVisible());
    check("Talk to a Friend is in the menu", (await page.locator('a[href="/friend"]').count()) > 0);
    for (const g of ["College friends", "First time meeting a girl", "Girlfriend & romance", "Everyday friendship", "Emotions & real life", "Professional & public"]) {
      await page.getByRole("button", { name: new RegExp(g.replace(/[&]/g, "\\&")) }).click();
      const n = await page.getByRole("radio").count();
      if (n < 4) check(`scenario group "${g}" lists scenarios`, false, `${n}`);
    }
    check("all 6 scenario groups list their scenarios", true);

    // ----- start a text chat (College friends → After class) -----
    await page.getByRole("button", { name: /College friends/ }).click();
    await page.getByRole("radio", { name: /After class/ }).click();
    await page.getByRole("button", { name: "Type instead" }).click();
    await page.waitForURL(/\/friend\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    const chatId = page.url().split("/").pop();
    let doc = await db.collection("friend_chats").findOne({ _id: chatId });
    check("chat starts: partner's first line saved", doc?.messages?.length === 1 && doc.messages[0].role === "assistant", doc?.messages?.[0]?.text?.slice(0, 80));
    check("chat saved with my user_id + prompt version + scenario", doc?.user_id === userA._id && doc?.prompt_version === "friend-v1" && doc?.scenario === "after-class");
    check("text mode: no sound played by itself", (await page.evaluate(() => window.__spoken.length)) === 0);

    // ----- context across turns -----
    await page.waitForLoadState("networkidle");
    const box = page.getByLabel("Your message");
    await box.fill("Honestly I'm tired. I stayed up late practising guitar for my band's gig on Friday.");
    await page.getByRole("button", { name: "Send" }).click();
    doc = await waitMessages(db, chatId, 3);
    check("my message + reply saved", (doc?.messages?.length ?? 0) >= 3, doc?.messages?.at(-1)?.text?.slice(0, 100));
    const firstReply = doc?.messages?.at(-1)?.text ?? "";
    check("reply is short and conversational (≤ 4 sentences)", (firstReply.match(/[.!?](\s|$)/g) ?? []).length <= 4 && firstReply.length < 450, `${firstReply.length} chars`);
    await page.getByLabel("Your message").fill("Quick test: what instrument did I say I play, and when is the gig?");
    await page.getByRole("button", { name: "Send" }).click();
    doc = await waitMessages(db, chatId, 5);
    const memory = doc?.messages?.at(-1)?.text ?? "";
    check("remembers earlier details (guitar, Friday)", /guitar/i.test(memory) && /friday/i.test(memory), memory.slice(0, 120));
    check("Just Talk mode: no coaching added", !doc?.messages?.some((m) => m.coach));

    // ----- Practise & Improve -----
    await page.getByRole("button", { name: "Practise & Improve" }).click();
    await page.waitForTimeout(800);
    await page.getByLabel("Your message").fill("Yesterday I goed to canteen and eated too much samosa.");
    await page.getByRole("button", { name: "Send" }).click();
    doc = await waitMessages(db, chatId, 7);
    const coached = doc?.messages?.at(-2);
    check("Practise mode: coaching saved with my message", coached?.role === "user" && coached?.coach?.natural?.length > 0, coached?.coach?.natural?.slice(0, 100));
    await page.getByText("Coach tips").last().waitFor({ timeout: 10_000 }).catch(() => {});
    check("Practise mode: coach tips shown", await page.getByText("More natural:").last().isVisible().catch(() => false));
    const mistakes = await db.collection("mistakes").countDocuments({ user_id: userA._id, source_feature: "friend" });
    check("natural version saved to my mistakes notebook (progress on)", mistakes >= 1, `${mistakes}`);

    // ----- Help me reply -----
    await page.getByRole("button", { name: "Help me reply" }).click();
    await page.getByRole("button", { name: /Funny/ }).click();
    await page.getByText("Finding good replies…").waitFor({ state: "detached", timeout: 60_000 }).catch(() => {});
    const ideas = page.getByLabel(/Reply idea \d/);
    const ideaCount = await ideas.count();
    const ideaTexts = ideaCount ? await ideas.evaluateAll((els) => els.map((e) => e.value)) : [];
    check("Help me reply: up to 3 replies", ideaCount >= 1 && ideaCount <= 3, `${ideaCount}`);
    check("Help me reply uses the chat (mentions samosa/canteen/food/gig/guitar)", ideaTexts.some((t) => /samosa|canteen|food|eat|gig|guitar|band/i.test(t)), ideaTexts[0]?.slice(0, 100));
    if (ideaCount) {
      await ideas.first().fill(`${ideaTexts[0]} (edited)`);
      await page.getByRole("dialog").getByRole("button", { name: "Listen" }).first().click().catch(() => {});
      const spokenIdea = await page.evaluate(() => window.__spoken.at(-1) ?? "");
      check("Help me reply: Listen speaks the (edited) reply", spokenIdea.includes("(edited)"));
      await page.getByRole("button", { name: "Send" }).first().click();
      doc = await waitMessages(db, chatId, 9);
      check("Help me reply: Send puts my chosen reply in the chat", doc?.messages?.some((m) => m.role === "user" && m.text.includes("(edited)")));
    }

    // ----- Make my English natural -----
    await page.getByLabel("Your message").fill("me and my friend is going for movie tomorrow, you want come?");
    await page.getByRole("button", { name: "Make it natural" }).click();
    await page.getByRole("button", { name: "Use this" }).waitFor({ timeout: 60_000 }).catch(() => {});
    const usable = await page.getByRole("button", { name: "Use this" }).isVisible().catch(() => false);
    check("Make it natural: shows a natural version", usable);
    if (usable) {
      await page.getByRole("button", { name: "Use this" }).click();
      const v = await page.getByLabel("Your message").inputValue();
      check("Make it natural: 'Use this' puts it in the box (not sent yet)", v.length > 10 && !/me and my friend is/i.test(v), v.slice(0, 100));
      await page.getByLabel("Your message").fill("");
    }

    // ----- Change scenario mid-chat -----
    const before = (await db.collection("friend_chats").findOne({ _id: chatId })).messages.length;
    await page.getByRole("button", { name: "Change scenario" }).click();
    await page.getByRole("button", { name: /Planning a date/ }).click();
    doc = await waitMessages(db, chatId, before + 2);
    check("Change scenario: chat continues with a note + new opening", doc?.scenario === "plan-date" && doc.messages.at(-2)?.role === "note", doc?.messages?.at(-1)?.text?.slice(0, 100));
    check("Change scenario: new partner (Riya) speaks", doc?.messages?.at(-1)?.name === "Riya");

    // ----- not limited to a fixed number of turns -----
    const turns = doc.messages.filter((m) => m.role === "user").length;
    check(`chat is still open after ${turns} turns (no fixed end)`, !doc.ended && (await page.getByLabel("Your message").isVisible()));

    // ----- Summary on request -----
    await page.getByRole("button", { name: "Summary" }).click();
    await page.getByRole("heading", { name: "Summary" }).waitFor({ timeout: 60_000 }).catch(() => {});
    check("Summary on request", await page.getByRole("heading", { name: "Summary" }).isVisible().catch(() => false));
    await page.getByRole("radio", { name: "4" }).click().catch(() => {});
    await page.waitForTimeout(800);
    check("confidence rating saved", (await db.collection("friend_chats").findOne({ _id: chatId }))?.confidence === 4);

    // ----- Voice loop (fake speech engine) -----
    await page.goto("/friend");
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => window.__sayQueue.push("I love playing cricket with my friends on Sundays"));
    await page.getByRole("button", { name: /Everyday friendship/ }).click();
    await page.getByRole("radio", { name: /Weekend plans/ }).click();
    await page.getByRole("button", { name: "Start Talking" }).click();
    await page.waitForURL(/\/friend\/[0-9a-f-]{36}/, { timeout: 60_000 });
    const voiceId = new URL(page.url()).pathname.split("/").pop();
    const vdoc = await waitMessages(db, voiceId, 3);
    check("voice: my spoken words become a message", vdoc?.messages?.some((m) => m.role === "user" && m.voice && /cricket/i.test(m.text)));
    await page.waitForTimeout(2500);
    const spoken = await page.evaluate(() => window.__spoken.length);
    const recStarts = await page.evaluate(() => window.__recStarts);
    check("voice: opening + reply are spoken aloud", spoken >= 2, `${spoken} spoken`);
    check("voice: after the reply it listens again (continuous talk)", recStarts >= 2, `${recStarts} listen starts`);
    check("voice: transcript stays visible", await page.getByText(/cricket/i).first().isVisible());
    check("voice: status line shown", (await page.getByRole("status").allInnerTexts()).some((t) => /Ready to talk|Listening|Speaking|Thinking/i.test(t)));

    // Stop speaking + replay
    await page.evaluate(() => (window.__holdSpeech = true));
    await page.getByRole("button", { name: "Replay last reply" }).click();
    await page.getByText(/is speaking/).waitFor({ timeout: 5000 }).catch(() => {});
    const cancelsBefore = await page.evaluate(() => window.__cancels);
    await page.getByRole("button", { name: "Stop speaking" }).click();
    await page.waitForTimeout(300);
    check("voice: Replay speaks the last reply again", (await page.evaluate(() => window.__spoken.length)) > spoken);
    check("voice: Stop speaking stops the voice", (await page.evaluate(() => window.__cancels)) > cancelsBefore && (await page.getByText("Ready to talk").isVisible()));

    // Pause / resume + mute + switch to text
    await page.getByRole("button", { name: "Pause" }).click();
    check("voice: Pause", await page.getByText("Paused").isVisible());
    await page.getByRole("button", { name: "Voice replies: on" }).click();
    check("voice: Mute voice replies", await page.getByRole("button", { name: "Voice replies: off" }).isVisible());
    await page.getByRole("button", { name: "Type instead" }).click();
    check("voice → text switch shows the text box", await page.getByLabel("Your message").isVisible());

    // Microphone permission denied
    await page.evaluate(() => (window.__micDenied = true));
    await page.getByRole("button", { name: "Start voice chat" }).click();
    await page.getByText(/allow the microphone/i).waitFor({ timeout: 5000 }).catch(() => {});
    check("mic denied: clear message + text box still there", (await page.getByText(/allow the microphone/i).isVisible()) && (await page.getByLabel("Your message").isVisible()));

    // ----- privacy -----
    const pageB = await logIn(browser, B.email, B.password);
    await pageB.goto(`/friend/${chatId}`);
    await pageB.waitForLoadState("networkidle");
    check("privacy: user B cannot open user A's friend chat", !(await pageB.getByText(/guitar/i).first().isVisible().catch(() => false)));
    await pageB.goto("/friend");
    await pageB.waitForLoadState("networkidle");
    check("privacy: user B's history is empty", !(await pageB.getByText("My conversations").isVisible().catch(() => false)));

    // ----- delete history -----
    await page.goto("/friend");
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: /Delete “/ }).first().click();
    await page.waitForTimeout(1000);
    const left = await db.collection("friend_chats").countDocuments({ user_id: userA._id });
    check("delete one conversation", left === 1, `${left} left`);
    await page.getByRole("button", { name: "Delete history" }).click();
    await page.getByRole("button", { name: "Yes, delete" }).click();
    await page.waitForTimeout(1000);
    check("delete all history", (await db.collection("friend_chats").countDocuments({ user_id: userA._id })) === 0);
    check("no audio is ever stored", (await db.listCollections({}, { nameOnly: true }).toArray()).every((c) => !/audio|recording/i.test(c.name)));

    // ----- other features still work -----
    for (const path of ["/", "/talk", "/library", "/practice", "/speak", "/interview", "/progress", "/settings"]) {
      const r = await page.goto(path);
      if (!r || r.status() >= 400) check(`page ${path} still opens`, false, `HTTP ${r?.status()}`);
    }
    check("other pages still open (Today, Talk, Library, Practice, Speak, Interview, Progress, Settings)", true);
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
