#!/usr/bin/env node
/**
 * Tests for scripts/migrate-mongo-to-postgres.mjs with MongoDB-shaped FIXTURES (no Atlas reads or writes).
 *
 *   node scripts/test-migration.mjs
 *       part 1: plan / copy / verify / re-run / --update on a throwaway local PostgreSQL (PGlite)
 *   TEST_DATABASE_URL=<the app's test db> BASE=http://localhost:3002 node scripts/test-migration.mjs
 *       part 2 too: a user copied from "MongoDB" logs in on the PostgreSQL app with their OLD password, and their
 *       OLD session cookie still works (Better Auth compatibility). Needs BETTER_AUTH_SECRET (same as the app).
 * Prints no secrets.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { hashPassword } from "better-auth/crypto";
import { serializeSignedCookie } from "better-call";
import pg from "pg";
import { checkTarget, planMigration, verifyMigration, writeMigration } from "./migrate-mongo-to-postgres.mjs";
import { startLocalPg } from "./pg-local.mjs";
import { testDatabaseUrl } from "./test-pg.mjs";

const env = { ...process.env };
try {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2];
  }
} catch {
  // environment only
}

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL  ${name}\n      ${String(err?.message ?? err).split("\n").slice(0, 4).join("\n      ")}`);
  }
}

const uid = () => crypto.randomUUID();
const now = new Date();
const days = (n) => new Date(Date.now() + n * 86_400_000);

/** A small MongoDB-shaped data set (same field names / types as the real collections), with edge cases. */
function fixtures({ password }) {
  const U = uid();
  const U2 = uid();
  const book = uid();
  const otherBook = uid();
  const ch1 = uid();
  const token = `tok${uid().replace(/-/g, "")}`;
  const data = {
    user: [
      { _id: U, name: "Test", email: `mig.${Date.now()}@example.test`, emailVerified: false, createdAt: now, updatedAt: now },
      { _id: U2, name: "Other", email: `mig2.${Date.now()}@example.test`, emailVerified: false, createdAt: now, updatedAt: now },
    ],
    account: [{ _id: uid(), accountId: U, providerId: "credential", userId: U, password, createdAt: now, updatedAt: now }],
    session: [
      { _id: uid(), expiresAt: days(20), token, createdAt: now, updatedAt: now, ipAddress: "", userAgent: "", userId: U },
      { _id: uid(), expiresAt: days(-1), token: `old${token}`, createdAt: now, updatedAt: now, userId: U }, // expired
    ],
    verification: [],
    profiles: [{ _id: uid(), user_id: U, created_at: now, updated_at: now, voice: "browser", tts_speed: 0.75, level: "B1", interests: ["travel"] }],
    books: [
      { _id: book, user_id: U, created_at: now, title: "Mine", author: "A", cover_url: null, source: "ai", level: "A2", genre: "Travel", is_public_domain: false, summary: "s", word_count: 10, chapter_count: 1 },
      { _id: otherBook, user_id: U2, created_at: now, title: "Theirs", author: null, cover_url: null, source: "upload", level: "B1", genre: null, is_public_domain: false, word_count: 0, chapter_count: 0, upload_pending: true },
      { _id: "not-a-uuid", user_id: U, title: "bad id", source: "ai" },
    ],
    chapters: [
      { _id: ch1, user_id: U, book_id: book, number: 1, title: "One", content: "Hello world", word_count: 2, created_at: now, questions: [{ question: "q", options: ["a", "b"], answer: 0, explanation: "e" }], key_words: [{ word: "w", meaning: "m", example: "x" }] },
      { _id: uid(), user_id: U, book_id: uid(), number: 1, title: "Orphan", content: "x", word_count: 1, created_at: now }, // book missing
      { _id: uid(), user_id: U, book_id: otherBook, number: 1, title: "Cross", content: "x", word_count: 1, created_at: now }, // another user's book
    ],
    reading_progress: [{ _id: uid(), user_id: U, book_id: book, chapter_id: uid(), created_at: now, minutes: 12.6, percent: 33.33, position: 3, status: "reading", updated_at: now }],
    saved_words: [
      { _id: uid(), user_id: U, word: "Hello", meaning: "hi", next_review_date: "2026-11-28", interval_days: 1, review_count: 0, created_at: now, source_book_id: uid() },
      { _id: uid(), user_id: U, word: "hello", meaning: "dup", next_review_date: "2026-11-28", interval_days: 1, review_count: 0, created_at: now },
    ],
    mistakes: [{ _id: uid(), user_id: U, created_at: now, wrong: "I go yesterday", right: "I went yesterday", reason: "past", type: "tense", source_feature: "talk", review_count: 0, correct_count: 0, last_reviewed_at: null }],
    conversations: [{ _id: uid(), user_id: U, created_at: now, updated_at: now, kind: "topic", topic: "day", title: "My day", messages: [{ role: "assistant", text: "Hi", at: now.toISOString() }], summary: null, ended: false }],
    saved_phrases: [{ _id: uid(), user_id: U, created_at: now, situation: "Office", phrase: "Could you help me?", usage_note: "polite" }],
    interview_sessions: [],
    answer_bank: [],
    daily_plan: [{ _id: uid(), user_id: U, date: "2026-11-26", story_book_id: book, backup_book_id: null, reason: "r", completed: false, created_at: now }],
    practice_log: [{ _id: uid(), user_id: U, date: new Date("2026-11-26T00:00:00Z"), feature: "reading", minutes: 5, created_at: now }],
    ai_usage: [
      { _id: uid(), user_id: U, created_at: now, feature: "talk.reply", model: "m", input_tokens: 1, output_tokens: 2, audio_seconds: 0, cost_usd: 0 },
      { _id: uid(), user_id: U, created_at: days(-200), feature: "talk.reply", model: "m", input_tokens: 1, output_tokens: 2, audio_seconds: 0, cost_usd: 0 }, // too old
    ],
    friend_chats: [{ _id: uid(), user_id: U, created_at: now, updated_at: now, scenario: "s", title: "t", mode: "talk", track: true, messages: [], summary: null, confidence: null, ended: false, prompt_version: "1", legacy_field: "x" }],
    watch_items: [],
    youtube_tokens: [{ _id: uid(), user_id: U, access_token: "x", expires_at: days(-1), created_at: now }], // expired
    rateLimit: [{ _id: uid(), key: "k", count: 1, lastRequest: Date.now() }],
  };
  return { data, U, token, book };
}

const PORT = 55498;
const local = await startLocalPg({ port: PORT });
const pool = new pg.Pool({ connectionString: local.url, max: 2 });
try {
  await promisify(execFile)(process.execPath, ["scripts/db-migrate.mjs"], { env: { ...process.env, DATABASE_URL: local.url, DATABASE_URL_UNPOOLED: "" } });
  const hash = await hashPassword("Known-Pass-123");
  const fx = fixtures({ password: hash });
  const read = async (name) => structuredClone(fx.data[name] ?? []);
  const plan = await planMigration(read, { collections: Object.keys(fx.data) });
  const rep = (name) => plan.tables.find((t) => t.name === name).report;

  await test("dry run: valid rows planned; problems reported (bad id, orphans, cross-user, duplicates, expired, old)", async () => {
    assert.equal(rep("books").ok, 2);
    assert.equal(rep("books").invalid["id is not a uuid"], 1);
    assert.equal(rep("chapters").ok, 1);
    assert.equal(rep("chapters").skipped["book_id points to a missing books row"], 1);
    assert.equal(rep("chapters").skipped["book_id belongs to another user"], 1);
    assert.equal(rep("saved_words").ok, 1);
    assert.equal(rep("saved_words").skipped["duplicate for unique rule saved_words_user_word_uidx"], 1);
    assert.equal(rep("session").ok, 1);
    assert.equal(rep("session").skipped["expired session"], 1);
    assert.equal(rep("ai_usage").ok, 1);
    assert.equal(rep("youtube_tokens").ok, 0);
    assert.ok(plan.notCopied.rateLimit);
  });
  await test("dry run: broken optional links are cleared (set null), extra fields and roundings are reported", async () => {
    assert.equal(rep("reading_progress").cleared["chapter_id pointed to a missing row (link cleared)"], 1);
    assert.equal(rep("saved_words").cleared["source_book_id pointed to a missing row (link cleared)"], 1);
    assert.equal(rep("friend_chats").extraFields.legacy_field, 1);
    assert.equal(rep("reading_progress").rounded, 1); // 12.6 minutes → 13
    const pl = plan.tables.find((t) => t.name === "practice_log").rows[0];
    assert.equal(pl.date, "2026-11-26", "a Date in a date column becomes YYYY-MM-DD");
  });
  await test("dry run writes nothing", async () => {
    assert.equal((await pool.query(`select count(*)::int n from "user"`)).rows[0].n, 0);
  });
  await test("target check: all tables, columns and unique indexes exist", async () => {
    assert.deepEqual(await checkTarget(pool), []);
  });
  await test("copy: every planned row inserted, read back and identical (field by field)", async () => {
    const w = await writeMigration(pool, plan);
    assert.equal(w.reduce((s, t) => s + t.inserted, 0), plan.tables.reduce((s, t) => s + t.rows.length, 0));
    const v = await verifyMigration(pool, plan);
    for (const t of v) assert.equal(t.same, t.planned, `${t.name}: ${JSON.stringify(t)}`);
  });
  await test("re-run: no duplicates, nothing inserted again (idempotent / resumable)", async () => {
    const before = (await pool.query(`select count(*)::int n from books`)).rows[0].n;
    const w = await writeMigration(pool, plan);
    assert.equal(w.reduce((s, t) => s + t.inserted, 0), 0);
    assert.equal((await pool.query(`select count(*)::int n from books`)).rows[0].n, before);
  });
  await test("changed in MongoDB: plain run keeps the copy; --update overwrites it; verify sees the difference", async () => {
    fx.data.books[0].title = "Mine (renamed)";
    const plan2 = await planMigration(read);
    await writeMigration(pool, plan2);
    assert.equal((await verifyMigration(pool, plan2)).find((t) => t.name === "books").differ, 1);
    const w = await writeMigration(pool, plan2, { update: true });
    assert.ok(w.find((t) => t.name === "books").updated >= 1);
    assert.equal((await verifyMigration(pool, plan2)).find((t) => t.name === "books").differ, 0);
  });
  await test("ids, owners and relations are kept exactly", async () => {
    const r = (await pool.query(`select b.id, b.user_id, c.book_id from books b join chapters c on c.book_id = b.id where b.id = $1`, [fx.book])).rows[0];
    assert.deepEqual([r.id, r.user_id, r.book_id], [fx.book, fx.U, fx.book]);
  });

  // ------------------------------------------------------------------ part 2: Better Auth compatibility on the real app
  if (process.env.BASE && process.env.TEST_DATABASE_URL) {
    const BASE = process.env.BASE;
    const secret = env.BETTER_AUTH_SECRET?.trim();
    const appDb = new pg.Pool({ connectionString: testDatabaseUrl(env), max: 2 });
    try {
      const fx2 = fixtures({ password: hash });
      const plan3 = await planMigration(async (n) => structuredClone(fx2.data[n] ?? []));
      await writeMigration(appDb, plan3);
      const email = fx2.data.user[0].email;
      await test("migrated user logs in on the PostgreSQL app with the OLD password", async () => {
        const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": "198.51.100.9" },
          body: JSON.stringify({ email, password: "Known-Pass-123" }),
        });
        assert.equal(res.status, 200);
        const wrong = await fetch(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": "198.51.100.10" },
          body: JSON.stringify({ email, password: "Wrong-Pass-123" }),
        });
        assert.equal(wrong.status, 401, "a wrong password is still refused");
      });
      await test("migrated OLD session cookie still works (no forced logout)", async () => {
        assert.ok(secret, "BETTER_AUTH_SECRET is needed for this check");
        const login = await fetch(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE, "x-forwarded-for": "198.51.100.11" },
          body: JSON.stringify({ email, password: "Known-Pass-123" }),
        });
        const name = login.headers.getSetCookie().map((c) => c.split("=")[0]).find((n) => n.endsWith("session_token"));
        assert.ok(name, "no session cookie name");
        const cookie = (await serializeSignedCookie(name, fx2.token, secret)).split(";")[0];
        const s = await fetch(`${BASE}/api/auth/get-session`, { headers: { Cookie: cookie } }).then((r) => r.json());
        assert.equal(s?.user?.email, email);
        assert.equal(s?.session?.token, fx2.token);
      });
    } finally {
      await appDb.end().catch(() => {});
    }
  } else {
    console.log("SKIP  part 2 (login with migrated password / session): set TEST_DATABASE_URL and BASE");
  }
} finally {
  await pool.end().catch(() => {});
  await local.close();
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
