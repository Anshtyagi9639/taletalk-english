#!/usr/bin/env node
/**
 * One-time copy: MongoDB Atlas (source, READ ONLY) → PostgreSQL / Neon (target).
 *
 *   node scripts/migrate-mongo-to-postgres.mjs            # DRY RUN (default): reads + checks everything, writes NOTHING
 *   node scripts/migrate-mongo-to-postgres.mjs --run      # copies (inserts missing rows; existing rows are left alone)
 *   node scripts/migrate-mongo-to-postgres.mjs --run --update   # final sync: also overwrites rows that changed in MongoDB
 *
 * Options: --source-db <name> (default MONGODB_DB_NAME) · --target <ENV NAME> (default DATABASE_URL_UNPOOLED, else DATABASE_URL)
 *
 * Rules:
 *  - MongoDB is only ever READ (find). Nothing in MongoDB is changed or deleted.
 *  - Ids are kept exactly (they are already uuid strings), so users, passwords (Better Auth hashes), sessions and
 *    every relation stay the same. Running it again never makes duplicates (insert … on conflict do nothing).
 *  - Every row is checked against the real PostgreSQL schema (drizzle/meta snapshot): types, required columns,
 *    owners (user_id must exist), relations (book_id …), unique rules (e.g. a word once per user, any case).
 *    Problems are reported and those rows are skipped; links to missing rows that may be empty are cleared.
 *  - Not copied: login rate-limit counters (temporary), expired sessions / tokens / verifications,
 *    AI usage older than 180 days.
 *  - The output shows counts, field NAMES and at most a few row ids (uuids) — never values, emails or secrets.
 *  - After --run every table is verified: every copied row is read back and compared field by field (hash).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { MongoClient } from "mongodb";
import pg from "pg";
import { pgConfig } from "./db-migrate.mjs";

// DATE columns ("YYYY-MM-DD") are read back as text, exactly like the app does (no time zone shifts).
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

// ---------------------------------------------------------------------------
// Target schema (from the migration snapshot, so it always matches drizzle/*.sql)
// ---------------------------------------------------------------------------

export function loadSchema(dir = "./drizzle") {
  const journal = JSON.parse(readFileSync(`${dir}/meta/_journal.json`, "utf8"));
  const last = journal.entries.at(-1);
  const snap = JSON.parse(readFileSync(`${dir}/meta/${String(last.idx).padStart(4, "0")}_snapshot.json`, "utf8"));
  const tables = {};
  for (const t of Object.values(snap.tables)) {
    const columns = {};
    for (const c of Object.values(t.columns)) {
      columns[c.name] = { type: c.type, notNull: Boolean(c.notNull), hasDefault: c.default !== undefined, generated: Boolean(c.generated) };
    }
    const uniques = [];
    for (const u of Object.values(t.uniqueConstraints ?? {})) uniques.push({ name: u.name, parts: u.columns.map((c) => ({ col: c })), where: null });
    for (const i of Object.values(t.indexes ?? {})) {
      if (!i.isUnique) continue;
      const parts = i.columns.map((c) => {
        if (!c.isExpression) return { col: c.expression };
        const m = String(c.expression).match(/^lower\("([a-z_]+)"\)$/i);
        if (!m) throw new Error(`unsupported index expression in ${t.name}`);
        return { col: m[1], lower: true };
      });
      const w = i.where ? String(i.where).match(/"([a-z_]+)" is not null/i) : null;
      uniques.push({ name: i.name, parts, where: w ? w[1] : null });
    }
    const fks = Object.values(t.foreignKeys ?? {}).map((f) => ({ col: f.columnsFrom[0], table: f.tableTo, onDelete: f.onDelete }));
    tables[t.name] = { columns, uniques, fks };
  }
  return tables;
}

// ---------------------------------------------------------------------------
// Collections → tables (dependency order: parents first)
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
export const PLAN = [
  { from: "user", to: "user" },
  { from: "account", to: "account" },
  { from: "session", to: "session", skip: (r, now) => r.expires_at && r.expires_at < now && "expired session" },
  { from: "verification", to: "verification", skip: (r, now) => r.expires_at && r.expires_at < now && "expired verification" },
  { from: "profiles", to: "profiles" },
  { from: "books", to: "books" },
  { from: "chapters", to: "chapters" },
  { from: "reading_progress", to: "reading_progress" },
  { from: "saved_words", to: "saved_words" },
  { from: "mistakes", to: "mistakes" },
  { from: "conversations", to: "conversations" },
  { from: "saved_phrases", to: "saved_phrases" },
  { from: "interview_sessions", to: "interview_sessions" },
  { from: "answer_bank", to: "answer_bank" },
  { from: "daily_plan", to: "daily_plan" },
  { from: "practice_log", to: "practice_log" },
  { from: "ai_usage", to: "ai_usage", skip: (r, now) => r.created_at && r.created_at < new Date(now - 180 * DAY) && "AI usage older than 180 days" },
  { from: "friend_chats", to: "friend_chats" },
  { from: "watch_items", to: "watch_items" },
  { from: "youtube_tokens", to: "youtube_tokens", skip: (r, now) => r.expires_at && r.expires_at < now && "expired YouTube token" },
];
/** Collections that are deliberately not copied. */
export const NOT_COPIED = { rateLimit: "login rate-limit counters (temporary; they rebuild by themselves)" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const snake = (k) => (k === "_id" ? "id" : k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));

/** Converts one MongoDB value for a PostgreSQL column. Returns { ok, value } or { ok: false, why }. */
function convert(v, type) {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (v && typeof v === "object" && v._bsontype === "ObjectId") v = v.toHexString();
  switch (type) {
    case "text":
      return typeof v === "string" ? { ok: true, value: v } : typeof v === "number" || typeof v === "boolean" ? { ok: true, value: String(v) } : { ok: false, why: "not text" };
    case "integer":
    case "bigint": {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isFinite(n)) return { ok: false, why: "not a number" };
      return { ok: true, value: Math.round(n), rounded: !Number.isInteger(n) };
    }
    case "double precision": {
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, why: "not a number" };
    }
    case "boolean":
      return typeof v === "boolean" ? { ok: true, value: v } : { ok: false, why: "not true/false" };
    case "timestamp with time zone": {
      const d = v instanceof Date ? v : typeof v === "string" || typeof v === "number" ? new Date(v) : null;
      return d && !Number.isNaN(d.getTime()) ? { ok: true, value: d } : { ok: false, why: "not a date/time" };
    }
    case "date": {
      if (typeof v === "string" && DATE.test(v)) return { ok: true, value: v };
      if (v instanceof Date && !Number.isNaN(v.getTime())) return { ok: true, value: v.toISOString().slice(0, 10) };
      return { ok: false, why: "not a YYYY-MM-DD date" };
    }
    case "jsonb":
      return { ok: true, value: v };
    case "text[]":
      return Array.isArray(v) && v.every((x) => typeof x === "string") ? { ok: true, value: v } : { ok: false, why: "not a list of text" };
    default:
      return { ok: false, why: `unsupported column type ${type}` };
  }
}

// ---------------------------------------------------------------------------
// Plan (no writes): read, convert, validate
// ---------------------------------------------------------------------------

/**
 * @param read  async (collectionName) => documents[]   (MongoDB find(), or test fixtures)
 * @returns { tables: [{ name, rows, report }], extraCollections, hashes }
 */
export async function planMigration(read, { schema = loadSchema(), now = new Date(), collections = [] } = {}) {
  const ids = {}; // table → Map(id → row) of rows that will be copied
  const out = [];
  for (const step of PLAN) {
    const t = schema[step.to];
    if (!t) throw new Error(`target table missing in schema: ${step.to}`);
    const docs = await read(step.from);
    const report = { source: docs.length, ok: 0, skipped: {}, invalid: {}, cleared: {}, rounded: 0, extraFields: {}, sampleIds: {} };
    const note = (bucket, why, id) => {
      report[bucket][why] = (report[bucket][why] ?? 0) + 1;
      const s = (report.sampleIds[why] ??= []);
      if (s.length < 3 && typeof id === "string" && UUID.test(id)) s.push(id);
    };
    const rows = [];
    for (const doc of docs) {
      const row = {};
      let bad = null;
      for (const [k, v] of Object.entries(doc)) {
        const col = snake(k);
        const c = t.columns[col];
        if (!c || c.generated) {
          if (!c) report.extraFields[k] = (report.extraFields[k] ?? 0) + 1;
          continue;
        }
        const r = convert(v, c.type);
        if (!r.ok) {
          bad = `${col}: ${r.why}`;
          break;
        }
        if (r.rounded) report.rounded++;
        if (r.value !== null || !c.hasDefault) row[col] = r.value;
      }
      const id = row.id;
      if (!bad && (typeof id !== "string" || !UUID.test(id))) bad = "id is not a uuid";
      if (!bad) {
        for (const [col, c] of Object.entries(t.columns)) {
          if (c.notNull && !c.hasDefault && !c.generated && (row[col] === undefined || row[col] === null)) {
            bad = `${col}: missing (required)`;
            break;
          }
        }
      }
      if (bad) {
        note("invalid", bad, id);
        continue;
      }
      const why = step.skip?.(row, now);
      if (why) {
        note("skipped", why, id);
        continue;
      }
      // Relations: the owner and parents must be copied too; optional links to missing rows are cleared.
      let orphan = null;
      for (const fk of t.fks) {
        const v = row[fk.col];
        if (v === undefined || v === null) continue;
        const parent = ids[fk.table];
        if (parent?.has(v)) {
          // A row may only point to rows of the SAME user (e.g. a chapter of someone else's book).
          const p = parent.get(v);
          if (row.user_id && p.user_id && p.user_id !== row.user_id && fk.table !== "user") orphan = `${fk.col} belongs to another user`;
          continue;
        }
        if (fk.onDelete === "set null") {
          row[fk.col] = null;
          note("cleared", `${fk.col} pointed to a missing row (link cleared)`, id);
        } else orphan = `${fk.col} points to a missing ${fk.table} row`;
      }
      if (orphan) {
        note("skipped", orphan, id);
        continue;
      }
      rows.push(row);
    }
    // Unique rules (first row wins; same order as in MongoDB).
    const seen = t.uniques.map(() => new Set());
    const unique = [];
    for (const row of rows) {
      let dup = null;
      t.uniques.forEach((u, i) => {
        if (dup) return;
        if (u.where && (row[u.where] === null || row[u.where] === undefined)) return;
        const key = JSON.stringify(u.parts.map((p) => (p.lower ? String(row[p.col] ?? "").toLowerCase() : (row[p.col] ?? null))));
        if (seen[i].has(key)) dup = `duplicate for unique rule ${u.name}`;
        else seen[i].add(key);
      });
      if (dup) note("skipped", dup, row.id);
      else unique.push(row);
    }
    report.ok = unique.length;
    ids[step.to] = new Map(unique.map((r) => [r.id, r]));
    out.push({ name: step.to, from: step.from, rows: unique, report });
  }
  const known = new Set([...PLAN.map((p) => p.from), ...Object.keys(NOT_COPIED)]);
  return { tables: out, extraCollections: collections.filter((c) => !known.has(c)), notCopied: NOT_COPIED };
}

// ---------------------------------------------------------------------------
// Write + verify
// ---------------------------------------------------------------------------

const qi = (s) => `"${s.replace(/"/g, '""')}"`;
const toParam = (v, type) => (v === null || v === undefined ? null : type === "jsonb" ? JSON.stringify(v) : v);

export async function writeMigration(pool, plan, { schema = loadSchema(), update = false, batch = 200 } = {}) {
  const results = [];
  for (const { name, rows } of plan.tables) {
    const t = schema[name];
    let inserted = 0;
    let updated = 0;
    for (let i = 0; i < rows.length; i += batch) {
      const part = rows.slice(i, i + batch);
      for (const row of part) {
        const cols = Object.keys(row);
        const vals = cols.map((c) => toParam(row[c], t.columns[c].type));
        const ph = cols.map((c, j) => `$${j + 1}${t.columns[c].type === "jsonb" ? "::jsonb" : ""}`);
        const base = `insert into ${qi(name)} (${cols.map(qi).join(", ")}) values (${ph.join(", ")})`;
        const set = cols.filter((c) => c !== "id").map((c) => `${qi(c)} = excluded.${qi(c)}`);
        const text = update && set.length ? `${base} on conflict (id) do update set ${set.join(", ")} returning (xmax = 0) as inserted` : `${base} on conflict do nothing returning true as inserted`;
        try {
          const r = await pool.query(text, vals);
          if (r.rows[0]?.inserted) inserted++;
          else if (r.rowCount) updated++;
        } catch (err) {
          // Another unique rule said no (e.g. the new app already created this word): keep the existing row.
          if (err?.code !== "23505") throw err;
        }
      }
    }
    results.push({ name, planned: rows.length, inserted, updated });
  }
  return results;
}

/** Canonical form for comparing a source row with what PostgreSQL returns (key order, dates, json). */
function canon(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  return v;
}
const rowHash = (row, cols) => createHash("sha256").update(JSON.stringify(cols.map((c) => canon(row[c])))).digest("hex");

/** Reads every planned row back and compares it field by field. Returns per-table { present, same, differ, missing, sampleIds }. */
export async function verifyMigration(pool, plan) {
  const out = [];
  for (const { name, rows } of plan.tables) {
    let present = 0;
    let same = 0;
    const differ = [];
    const missing = [];
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      const got = new Map((await pool.query(`select * from ${qi(name)} where id = any($1)`, [part.map((r) => r.id)])).rows.map((r) => [r.id, r]));
      for (const r of part) {
        const db = got.get(r.id);
        if (!db) {
          missing.push(r.id);
          continue;
        }
        present++;
        const cols = Object.keys(r);
        if (rowHash(r, cols) === rowHash(db, cols)) same++;
        else differ.push(r.id);
      }
    }
    out.push({ name, planned: rows.length, present, same, differ: differ.length, missing: missing.length, sampleIds: [...differ, ...missing].slice(0, 3) });
  }
  return out;
}

/** Target checks (read only): every table and column of the schema exists. */
export async function checkTarget(pool, schema = loadSchema()) {
  const { rows } = await pool.query("select table_name, column_name from information_schema.columns where table_schema = 'public'");
  const have = new Map();
  for (const r of rows) (have.get(r.table_name) ?? have.set(r.table_name, new Set()).get(r.table_name)).add(r.column_name);
  const problems = [];
  for (const [t, def] of Object.entries(schema)) {
    if (!have.has(t)) problems.push(`table ${t} is missing`);
    else for (const c of Object.keys(def.columns)) if (!have.get(t).has(c)) problems.push(`column ${t}.${c} is missing`);
  }
  const idx = (await pool.query("select indexname from pg_indexes where schemaname = 'public'")).rows.map((r) => r.indexname);
  for (const def of Object.values(schema)) for (const u of def.uniques) if (!idx.includes(u.name)) problems.push(`unique index ${u.name} is missing`);
  return problems;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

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

function printPlan(plan) {
  let total = 0;
  for (const { name, from, report: r } of plan.tables) {
    total += r.ok;
    const extra = Object.entries(r.extraFields);
    console.log(`${from.padEnd(19)} → ${name.padEnd(19)} source ${String(r.source).padStart(5)}  copy ${String(r.ok).padStart(5)}`);
    for (const [why, n] of Object.entries(r.skipped)) console.log(`      skipped ${n}: ${why}${r.sampleIds[why]?.length ? ` (e.g. ${r.sampleIds[why].join(", ")})` : ""}`);
    for (const [why, n] of Object.entries(r.invalid)) console.log(`      INVALID ${n}: ${why}${r.sampleIds[why]?.length ? ` (e.g. ${r.sampleIds[why].join(", ")})` : ""}`);
    for (const [why, n] of Object.entries(r.cleared)) console.log(`      fixed   ${n}: ${why}`);
    if (r.rounded) console.log(`      rounded ${r.rounded} non-whole numbers in whole-number columns`);
    if (extra.length) console.log(`      fields not in the new schema (NOT copied): ${extra.map(([k, n]) => `${k} ×${n}`).join(", ")}`);
  }
  for (const [c, why] of Object.entries(plan.notCopied)) console.log(`${c.padEnd(19)}   not copied: ${why}`);
  if (plan.extraCollections.length) console.log(`collections with no table (NOT copied): ${plan.extraCollections.join(", ")}`);
  console.log(`\nrows to copy: ${total}`);
}

async function main() {
  const args = process.argv.slice(2);
  const run = args.includes("--run");
  const update = args.includes("--update");
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const env = loadEnv();
  const sourceDb = opt("--source-db") ?? env.MONGODB_DB_NAME?.trim();
  const targetName = opt("--target") ?? (env.DATABASE_URL_UNPOOLED?.trim() ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL");
  if (!env.MONGODB_URI?.trim() || !sourceDb) {
    console.error("Set MONGODB_URI and MONGODB_DB_NAME (the source). Nothing was changed.");
    process.exit(1);
  }
  if (update && !run) {
    console.error("--update needs --run. Nothing was changed.");
    process.exit(1);
  }
  const targetRaw = env[targetName]?.trim();
  if (run && !targetRaw) {
    console.error(`--run needs the target database in ${targetName}. Nothing was changed.`);
    process.exit(1);
  }

  console.log(`${run ? (update ? "COPY + UPDATE" : "COPY") : "DRY RUN (nothing is written)"} · source: MongoDB database (${sourceDb.length} chars) · target: ${targetRaw ? targetName : "(none: plan only)"}\n`);
  const mongo = new MongoClient(env.MONGODB_URI.trim(), { serverSelectionTimeoutMS: 15_000, appName: "taletalk-migrate" });
  let pool = null;
  try {
    await mongo.connect();
    const db = mongo.db(sourceDb);
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    const plan = await planMigration((name) => (collections.includes(name) ? db.collection(name).find({}).toArray() : []), { collections });
    printPlan(plan);
    // Passwords: Better Auth scrypt hashes ("salt:key" in hex) work unchanged — counted, never shown.
    const acc = plan.tables.find((t) => t.name === "account").rows;
    const withPw = acc.filter((a) => a.password);
    const scrypt = withPw.filter((a) => /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(a.password)).length;
    console.log(`password hashes: ${scrypt} of ${withPw.length} in Better Auth's scrypt format (they keep working)`);

    if (targetRaw) {
      const c = pgConfig(targetRaw);
      if (c.problem) throw new Error(`${targetName} ${c.problem}`);
      pool = new pg.Pool({ connectionString: c.connectionString, enableChannelBinding: c.enableChannelBinding, max: 2, connectionTimeoutMillis: 15_000 });
      const problems = await checkTarget(pool);
      if (problems.length) {
        console.log(`\nTARGET NOT READY (run npm run db:migrate first): ${problems.slice(0, 8).join("; ")}${problems.length > 8 ? " …" : ""}`);
        process.exitCode = 1;
        return;
      }
      console.log("\ntarget schema: all tables, columns and unique indexes present");
      if (!run) {
        const existing = await verifyMigration(pool, plan);
        const already = existing.reduce((s, t) => s + t.present, 0);
        console.log(`already in the target: ${already} of the rows to copy (those are kept as they are unless --update)`);
        return;
      }
      const written = await writeMigration(pool, plan, { update });
      for (const w of written) console.log(`${w.name.padEnd(19)} inserted ${w.inserted}${update ? `, updated ${w.updated}` : ""} (of ${w.planned})`);
      const check = await verifyMigration(pool, plan);
      let bad = 0;
      console.log("\nverify (every copied row read back and compared field by field):");
      for (const v of check) {
        const ok = v.missing === 0 && (update ? v.differ === 0 : true);
        if (!ok) bad++;
        console.log(`  ${ok ? "OK  " : "FAIL"} ${v.name.padEnd(19)} present ${v.present}/${v.planned}, identical ${v.same}${v.differ ? `, different ${v.differ} (kept existing rows; use --update to overwrite)` : ""}${v.missing ? `, MISSING ${v.missing}` : ""}${v.sampleIds.length ? ` (e.g. ${v.sampleIds.join(", ")})` : ""}`);
      }
      console.log(bad ? `\n${bad} table(s) need attention.` : "\nAll rows are in PostgreSQL.");
      if (bad) process.exitCode = 1;
    }
  } catch (err) {
    const msg = String(err?.message ?? err).replace(/(mongodb(\+srv)?|postgres(ql)?):\/\/\S+/gi, "<url>").replace(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(mongodb\.net|neon\.tech)/gi, "<host>").slice(0, 200);
    console.error(`Migration stopped (${err?.code ?? err?.name ?? "error"}): ${msg}`);
    process.exitCode = 1;
  } finally {
    await mongo.close().catch(() => {});
    await pool?.end().catch(() => {});
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}`) await main();
