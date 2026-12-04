#!/usr/bin/env node
/**
 * Integration tests for the PostgreSQL layer (lib/db/postgres.ts, lib/db/scoped.ts, lib/db/minutes.ts) on a
 * throwaway local PostgreSQL (PGlite, in memory, 127.0.0.1 only). No cloud database, no secrets.
 *
 *   node scripts/test-db-layer.mjs
 *
 * Checks: user isolation (another user can never read / change / delete my rows), owner and id cannot be forged,
 * atomic upserts + jsonb appends under parallel requests, case-insensitive and partial unique indexes, cascade /
 * set-null deletes, transactions (all or nothing), full-text search, date handling, TLS rules for DATABASE_URL,
 * error categories and log redaction.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalPg } from "./pg-local.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Load the app's TypeScript modules directly ("server-only" is a no-op outside Next.js here).
require.cache[require.resolve("server-only")] = { exports: {}, loaded: true, id: "server-only" };
require.extensions[".ts"] = (module, filename) => {
  const js = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  module._compile(js, filename);
};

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

const PORT = 55499;
const local = await startLocalPg({ port: PORT });
try {
  // Schema: the real migrations (same command as production: npm run db:migrate). Async: this process IS the server.
  await promisify(execFile)(process.execPath, ["scripts/db-migrate.mjs"], { cwd: ROOT, env: { ...process.env, DATABASE_URL: local.url, DATABASE_URL_UNPOOLED: "" } });
  process.env.DATABASE_URL = local.url;

  const P = require(resolve(ROOT, "lib/db/postgres.ts"));
  const S = require(resolve(ROOT, "lib/db/scoped.ts"));
  const M = require(resolve(ROOT, "lib/db/minutes.ts"));
  const E = require(resolve(ROOT, "lib/db/errors.ts"));
  const { eq, sql } = require("drizzle-orm");
  const pool = P.getPool();

  const A = crypto.randomUUID();
  const B = crypto.randomUUID();
  for (const [id, email] of [[A, "a@example.test"], [B, "b@example.test"]]) {
    await pool.query(`insert into "user" (id, name, email) values ($1, 'x', $2)`, [id, email]);
  }
  const dbA = await S.userDbFor(A);
  const dbB = await S.userDbFor(B);
  const newBook = (extra = {}) => ({ title: "My book", author: null, cover_url: null, source: "upload", level: "A2", genre: null, is_public_domain: false, ...extra });

  // ------------------------------------------------------------------ isolation
  const bookA = await dbA.books.insert(newBook());
  await test("isolation: another user cannot see my rows (find / findOne / count)", async () => {
    assert.equal((await dbB.books.find()).length, 0);
    assert.equal(await dbB.books.findOne({ where: eq(dbB.books.t.id, bookA) }), null);
    assert.equal(await dbB.books.count(), 0);
    assert.equal(await dbA.books.count(), 1);
  });
  await test("isolation: another user cannot change or delete my rows (0 rows matched)", async () => {
    assert.equal(await dbB.books.update(eq(dbB.books.t.id, bookA), { title: "hacked" }), 0);
    assert.equal(await dbB.books.delete(eq(dbB.books.t.id, bookA)), 0);
    assert.equal((await dbA.books.findOne({ where: eq(dbA.books.t.id, bookA) }))?.title, "My book");
  });
  await test("isolation: the owner cannot be forged on insert or moved on update", async () => {
    const id = await dbB.books.insert({ ...newBook(), user_id: A });
    assert.equal((await pool.query("select user_id from books where id = $1", [id])).rows[0].user_id, B);
    await dbA.books.update(eq(dbA.books.t.id, bookA), { user_id: B, id: crypto.randomUUID(), title: "Renamed" });
    const row = (await pool.query("select id, user_id, title from books where id = $1", [bookA])).rows[0];
    assert.deepEqual([row.user_id, row.title], [A, "Renamed"]);
    await dbB.books.delete(eq(dbB.books.t.id, id));
  });
  await test("isolation: aggregates (select / group by) only see my rows", async () => {
    await dbB.practice_log.insert({ feature: "talk", date: "2026-11-20", minutes: 99 });
    const mine = await dbA.practice_log.select({ m: sql`coalesce(sum(${dbA.practice_log.t.minutes}), 0)::int` });
    assert.equal(mine[0].m, 0);
  });

  // ------------------------------------------------------------------ atomic updates
  await test("parallel minutes (upsert + increment): 25 requests → 25 minutes, one row", async () => {
    await Promise.all(Array.from({ length: 25 }, () => M.addMinutes(dbA, "reading", "2026-11-27", 1)));
    const rows = await dbA.practice_log.find({ where: eq(dbA.practice_log.t.feature, "reading") });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].minutes, 25);
    assert.equal(rows[0].date, "2026-11-27", "a DATE must come back as the same YYYY-MM-DD string");
  });
  await test("parallel chat messages (jsonb append, like $push): 20 sends → 20 messages, none lost", async () => {
    const t = dbA.conversations.t;
    const id = await dbA.conversations.insert({ kind: "topic", topic: "x", title: "x", messages: [] });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        dbA.conversations.update(eq(t.id, id), { messages: sql`${t.messages} || ${JSON.stringify([{ role: "user", text: `m${i}` }])}::jsonb` }),
      ),
    );
    const row = await dbA.conversations.findOne({ where: eq(t.id, id) });
    assert.equal(row.messages.length, 20);
    assert.equal(new Set(row.messages.map((m) => m.text)).size, 20);
  });
  await test("upsert keeps the existing row when nothing should change (daily plan once a day)", async () => {
    const t = dbA.daily_plan.t;
    await dbA.daily_plan.upsert({ date: "2026-11-27", reason: "first", completed: false }, { target: [t.user_id, t.date] });
    await dbA.daily_plan.upsert({ date: "2026-11-27", reason: "second", completed: false }, { target: [t.user_id, t.date] });
    const rows = await dbA.daily_plan.find();
    assert.deepEqual(rows.map((r) => r.reason), ["first"]);
  });

  // ------------------------------------------------------------------ unique rules
  await test("saved words are unique per user, ignoring case (Hello = hello) → duplicate error", async () => {
    const w = { word: "Hello", meaning: "hi", next_review_date: "2026-11-28" };
    await dbA.saved_words.insert(w);
    await assert.rejects(dbA.saved_words.insert({ ...w, word: "hello" }), (e) => P.isDuplicate(e));
    await dbB.saved_words.insert({ ...w, word: "hello" }); // another user: fine
  });
  await test("Gutenberg book once per user (partial unique), many books without a Gutenberg id", async () => {
    await dbA.books.insert(newBook({ source: "gutenberg", gutenberg_id: 11 }));
    await assert.rejects(dbA.books.insert(newBook({ source: "gutenberg", gutenberg_id: 11 })), (e) => P.isDuplicate(e));
    await dbA.books.insert(newBook());
    await dbA.books.insert(newBook());
    await dbB.books.insert(newBook({ source: "gutenberg", gutenberg_id: 11 }));
  });

  // ------------------------------------------------------------------ relations, transactions, search
  await test("deleting a book removes its chapters + progress and forgets it in plans and saved words", async () => {
    const book = await dbA.books.insert(newBook());
    const ch = await dbA.chapters.insert({ book_id: book, number: 1, title: "One", content: "text", word_count: 1 });
    await dbA.reading_progress.insert({ book_id: book, chapter_id: ch, status: "reading" });
    await dbA.daily_plan.insert({ date: "2026-11-01", story_book_id: book });
    await dbA.saved_words.insert({ word: "zebra", meaning: "z", next_review_date: "2026-11-28", source_book_id: book });
    await dbA.books.delete(eq(dbA.books.t.id, book));
    assert.equal(await dbA.chapters.count(eq(dbA.chapters.t.book_id, book)), 0);
    assert.equal(await dbA.reading_progress.count(eq(dbA.reading_progress.t.book_id, book)), 0);
    assert.equal((await dbA.daily_plan.findOne({ where: eq(dbA.daily_plan.t.date, "2026-11-01") })).story_book_id, null);
    assert.equal((await dbA.saved_words.findOne({ where: eq(dbA.saved_words.t.word, "zebra") })).source_book_id, null);
  });
  await test("transaction: a failure in the middle saves nothing (all or nothing)", async () => {
    const before = await dbA.books.count();
    await assert.rejects(
      dbA.transaction(async (tx) => {
        const id = await tx.books.insert(newBook({ title: "half" }));
        await tx.chapters.insert({ book_id: id, number: 1, title: "a", content: "b" });
        await tx.chapters.insert({ book_id: id, number: 1, title: "dup", content: "c" }); // same number → unique error
      }),
    );
    assert.equal(await dbA.books.count(), before);
  });
  await test("search inside books: English stemming, quoted phrases, -minus words; only my chapters", async () => {
    const book = await dbA.books.insert(newBook({ title: "Foxes" }));
    await dbA.chapters.insert({ book_id: book, number: 1, title: "Chapter one", content: "The quick brown foxes jumped over the lazy dog." });
    const t = dbA.chapters.t;
    const hits = async (db, q) => (await db.chapters.select({ id: t.id }, { where: sql`${t.search} @@ websearch_to_tsquery('english', ${q})` })).length;
    assert.equal(await hits(dbA, "fox"), 1, "stemming: fox ~ foxes");
    assert.equal(await hits(dbA, '"brown fox"'), 1, "phrase");
    assert.equal(await hits(dbA, "fox -quick"), 0, "minus word");
    assert.equal(await hits(dbB, "fox"), 0, "another user's chapters are not searched");
  });
  await test("out(): plain objects for the UI (ISO dates, no user_id, no search column)", async () => {
    const row = await dbA.books.findOne({ where: eq(dbA.books.t.id, bookA) });
    const o = S.out(row);
    assert.equal(typeof o.created_at, "string");
    assert.ok(!("user_id" in o) && !("search" in o));
    const ch = await dbA.chapters.findOne();
    assert.ok(!("search" in ch), "the search column is never selected by default");
  });

  // ------------------------------------------------------------------ settings, errors, redaction
  await test("DATABASE_URL rules: TLS always verified; TLS-off refused; localhost allowed (tests)", async () => {
    const neon = "postgresql://u:p@ep-cool-name-123456-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
    const c = P.databaseConfig({ DATABASE_URL: neon });
    assert.ok(c.ok && c.pooled && c.channelBinding && !c.local);
    assert.match(c.connectionString, /sslmode=verify-full/);
    assert.doesNotMatch(c.connectionString, /channel_binding/);
    for (const bad of ["sslmode=disable", "sslmode=allow", "sslmode=no-verify"]) {
      assert.equal(P.databaseConfig({ DATABASE_URL: neon.replace("sslmode=require", bad) }).ok, false, bad);
    }
    assert.match(P.databaseConfig({ DATABASE_URL: neon.replace("?sslmode=require&", "?") }).connectionString, /sslmode=verify-full/, "no sslmode → verify-full");
    assert.equal(P.databaseConfig({}).problem, "DATABASE_URL is not set");
    assert.equal(P.databaseConfig({ DATABASE_URL: "mongodb+srv://x" }).ok, false);
    assert.equal(P.databaseConfig({ DATABASE_URL: "not a url" }).ok, false);
    assert.ok(P.databaseConfig({ DATABASE_URL: local.url }).local);
  });
  await test("error categories for PostgreSQL / Neon errors", async () => {
    const cases = [
      [{ code: "28P01", message: 'password authentication failed for user "x"' }, "auth_failed"],
      [{ code: "3D000", message: 'database "x" does not exist' }, "auth_failed"],
      [{ code: "53300", message: "too many connections" }, "too_many_connections"],
      [{ code: "42P01", message: 'relation "books" does not exist' }, "schema_missing"],
      [{ code: "57P01", message: "terminating connection due to administrator command" }, "connection_closed"],
      [{ message: "Your project has exceeded the compute time quota. Upgrade your plan." }, "quota"],
      [{ message: "timeout exceeded when trying to connect" }, "timeout"],
      [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND ep-x.neon.tech" }, "dns"],
      [{ code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:1" }, "network_blocked"],
      [{ code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", message: "unable to verify the first certificate" }, "tls"],
      [{ message: "DATABASE_URL is not set" }, "not_configured"],
    ];
    for (const [err, want] of cases) assert.equal(E.classifyDbError(err), want, JSON.stringify(err));
  });
  await test("log redaction: no connection string, Neon host, user name or password", async () => {
    const line = E.redactText(
      'connect to postgresql://neondb_owner:s3cret-pass@ep-cool-name-123456-pooler.us-east-1.aws.neon.tech/neondb failed: password authentication failed for user "neondb_owner" at ep-cool-name-123456.us-east-1.aws.neon.tech',
    );
    for (const leak of ["s3cret-pass", "neondb_owner", "ep-cool-name", "neon.tech"]) assert.ok(!line.includes(leak), `leaked ${leak}: ${line}`);
  });
  await test("database down → health says 'unreachable' (friendly), never throws", async () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://postgres@127.0.0.1:1/postgres";
    const errors = [];
    const orig = console.error;
    console.error = (...a) => errors.push(a.join(" "));
    try {
      const r = await P.pingDb();
      assert.deepEqual(r, { ok: false, error: "unreachable" });
      assert.ok(errors.some((l) => /category=network_blocked/.test(l)), errors.join("\n"));
    } finally {
      console.error = orig;
      process.env.DATABASE_URL = saved;
    }
    assert.equal((await P.pingDb()).ok, true, "and it recovers when the database is back");
  });

  await pool.end().catch(() => {});
} finally {
  await local.close();
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
