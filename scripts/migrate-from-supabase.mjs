#!/usr/bin/env node
/**
 * One-time copy of the old Supabase data into MongoDB (safe to run again).
 *
 *   node scripts/migrate-from-supabase.mjs              → DRY RUN: only counts, writes nothing
 *   node scripts/migrate-from-supabase.mjs --run        → copy (upsert by the old id, so re-running never duplicates)
 *   node scripts/migrate-from-supabase.mjs --rollback   → delete ONLY the documents this script copied
 *
 * Needs (in .env.local or the environment): SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL), SUPABASE_SECRET_KEY,
 * MONGODB_URI, MONGODB_DB_NAME.
 *
 * Accounts: passwords cannot be copied (Supabase does not give out password hashes through its API).
 * So FIRST create your account again in the new app with the SAME email. The script then links your
 * old data to your new account by email (old user id → new user id). People who have not signed up
 * again are skipped and listed.
 *
 * Supabase is only READ. Nothing is deleted there. Uploaded original files (Storage) are not copied:
 * their text is already in `chapters`.
 */
import { readFileSync } from "node:fs";
import { MongoClient } from "mongodb";

const MODE = process.argv.includes("--rollback") ? "rollback" : process.argv.includes("--run") ? "run" : "dry-run";
const TAG = "supabase"; // every copied document gets migrated_from: "supabase" (used by --rollback)

// ---------------------------------------------------------------------------
// Settings (never printed)
// ---------------------------------------------------------------------------
function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    // no .env.local: use the environment only
  }
  return env;
}
const env = loadEnv();
const SUPA_URL = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
const SUPA_KEY = env.SUPABASE_SECRET_KEY || "";
const need = (name, value) => {
  if (!value) {
    console.error(`Missing ${name}. Add it to .env.local (see .env.example).`);
    process.exit(1);
  }
};
need("MONGODB_URI", env.MONGODB_URI);
need("MONGODB_DB_NAME", env.MONGODB_DB_NAME);
if (MODE !== "rollback") {
  need("SUPABASE_URL", SUPA_URL);
  need("SUPABASE_SECRET_KEY", SUPA_KEY);
}

// ---------------------------------------------------------------------------
// Supabase (read only)
// ---------------------------------------------------------------------------
function supaHeaders() {
  const h = { apikey: SUPA_KEY, Accept: "application/json" };
  if (SUPA_KEY.startsWith("eyJ")) h.Authorization = `Bearer ${SUPA_KEY}`; // old JWT-style service key
  return h;
}

async function supaGet(path) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${SUPA_URL}${path}`, { headers: supaHeaders(), signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return await res.json();
    } catch (err) {
      if (attempt >= 3) throw new Error(`Supabase request failed (${path.split("?")[0]}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

/** All rows of a table (the secret key skips RLS), 1000 at a time. */
async function allRows(table, order = "id") {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await supaGet(`/rest/v1/${table}?select=*&order=${order}.asc&limit=1000&offset=${offset}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function allUsers() {
  const users = [];
  for (let page = 1; ; page++) {
    const data = await supaGet(`/auth/v1/admin/users?page=${page}&per_page=1000`);
    const list = data.users ?? [];
    users.push(...list.map((u) => ({ id: u.id, email: String(u.email ?? "").toLowerCase() })));
    if (list.length < 1000) return users;
  }
}

// ---------------------------------------------------------------------------
// Row → document
// ---------------------------------------------------------------------------
const DATE_FIELDS = ["created_at", "updated_at", "last_reviewed_at"];
const NUMBER_FIELDS = ["percent", "tts_speed", "audio_seconds", "cost_usd"];

function toDoc(row, userId) {
  const doc = { ...row };
  delete doc.search; // Postgres-only search column (MongoDB has its own text index)
  delete doc.file_path; // Storage path: original files are not copied
  for (const f of DATE_FIELDS) if (doc[f]) doc[f] = new Date(doc[f]);
  for (const f of NUMBER_FIELDS) if (doc[f] !== undefined && doc[f] !== null) doc[f] = Number(doc[f]);
  if (doc.id !== undefined) {
    doc._id = doc.id;
    delete doc.id;
  }
  doc.user_id = userId;
  doc.migrated_from = TAG;
  return doc;
}

/** Tables in the order they depend on each other. (audio_cache is not used any more.) */
const TABLES = [
  "profiles", "books", "chapters", "reading_progress", "saved_words", "mistakes", "conversations",
  "saved_phrases", "interview_sessions", "answer_bank", "daily_plan", "practice_log", "ai_usage",
];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000, appName: "taletalk-migrate" });

async function main() {
  await client.connect();
  const db = client.db(env.MONGODB_DB_NAME);
  console.log(`Mode: ${MODE} · MongoDB database: ${env.MONGODB_DB_NAME}`);

  if (MODE === "rollback") {
    for (const t of TABLES) {
      const res = await db.collection(t).deleteMany({ migrated_from: TAG });
      console.log(`  ${t.padEnd(20)} removed ${res.deletedCount}`);
    }
    console.log("Rollback done. Supabase was not touched. New data made in the new app was kept.");
    return;
  }

  // 1. Old user id → new user id (same email).
  const oldUsers = await allUsers();
  const newUsers = await db.collection("user").find({}, { projection: { _id: 1, id: 1, email: 1 } }).toArray();
  const newByEmail = new Map(newUsers.map((u) => [String(u.email).toLowerCase(), String(u.id ?? u._id)]));
  const idMap = new Map();
  const missing = [];
  for (const u of oldUsers) {
    const id = newByEmail.get(u.email);
    if (id) idMap.set(u.id, id);
    else missing.push(u.email);
  }
  console.log(`Users in Supabase: ${oldUsers.length} · linked by email: ${idMap.size} · not signed up again yet: ${missing.length}`);
  for (const e of missing) console.log(`  skip (sign up again first): ${e.replace(/^(.).*(@.*)$/, "$1***$2")}`);

  // 2. Copy every table.
  const bookOwner = new Map(); // book id → old user id (chapters have no user_id column)
  const report = [];
  for (const table of TABLES) {
    const rows = await allRows(table, table === "profiles" ? "user_id" : "id");
    if (table === "books") for (const b of rows) bookOwner.set(b.id, b.user_id);
    const docs = [];
    let skipped = 0;
    for (const row of rows) {
      const oldUser = table === "chapters" ? bookOwner.get(row.book_id) : row.user_id;
      const newUser = idMap.get(oldUser);
      if (!newUser) {
        skipped++;
        continue;
      }
      docs.push(toDoc(row, newUser));
    }

    let written = 0;
    let conflicts = 0;
    if (MODE === "run" && docs.length) {
      const col = db.collection(table);
      for (let i = 0; i < docs.length; i += 500) {
        const ops = docs.slice(i, i + 500).map((d) =>
          table === "profiles"
            ? // One profile per user: update the one made in the new app, or create it.
              { updateOne: { filter: { user_id: d.user_id }, update: { $set: d, $setOnInsert: { _id: crypto.randomUUID() } }, upsert: true } }
            : { replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } },
        );
        if (table === "profiles") for (const op of ops) delete op.updateOne.update.$set._id;
        try {
          const res = await col.bulkWrite(ops, { ordered: false });
          written += res.upsertedCount + res.matchedCount;
        } catch (err) {
          // Duplicate key = the new app already has this (e.g. today's minutes, the same saved word): keep the new one.
          const res = err.result;
          const dupes = (err.writeErrors ?? []).filter((w) => w.code === 11000).length;
          if (!res || dupes !== (err.writeErrors ?? []).length) throw err;
          written += res.upsertedCount + res.matchedCount;
          conflicts += dupes;
        }
      }
    }
    // Check: how many copied documents are in MongoDB now for these users.
    const inMongo = await db.collection(table).countDocuments({ migrated_from: TAG, user_id: { $in: [...idMap.values()] } });
    report.push({ table, supabase: rows.length, toCopy: docs.length, skipped, written, conflicts, inMongo });
  }

  console.log("\nTable                 Supabase  to copy  skipped  written  kept-new  in MongoDB");
  let ok = true;
  for (const r of report) {
    const match = MODE !== "run" || r.inMongo >= r.toCopy - r.conflicts;
    if (!match) ok = false;
    console.log(
      `${r.table.padEnd(20)} ${String(r.supabase).padStart(9)} ${String(r.toCopy).padStart(8)} ${String(r.skipped).padStart(8)} ${String(r.written).padStart(8)} ${String(r.conflicts).padStart(9)} ${String(r.inMongo).padStart(11)}${match ? "" : "  ← MISMATCH"}`,
    );
  }
  if (MODE === "dry-run") console.log("\nDry run: nothing was written. Run again with --run to copy.");
  else console.log(ok ? "\nDone: every row was copied (counts match)." : "\nSome counts do not match. Run again (it is safe), or --rollback.");
  if (!ok) process.exitCode = 1;
}

main()
  .catch((err) => {
    const safe = String(err?.message ?? err).replaceAll(env.MONGODB_URI, "<MONGODB_URI>").replaceAll(SUPA_KEY || "\u0000", "<key>");
    console.error("Migration stopped:", safe);
    process.exitCode = 1;
  })
  .finally(() => client.close());
