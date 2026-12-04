/**
 * Test-only access to the PostgreSQL TEST database (used by test-e2e, test-friend, test-watch, test-auth-hosts).
 *
 * SAFETY — these tests DELETE data at the end, so:
 *   - they use TEST_DATABASE_URL only (never the app's DATABASE_URL), and refuse to run on Vercel;
 *   - the test database must be on this computer (scripts/pg-local.mjs) OR its database name must end with "_test"
 *     (e.g. a Neon branch "test" with a database "taletalk_test");
 *   - they refuse if TEST_DATABASE_URL is the same as DATABASE_URL.
 * The app server under test must use the same database:
 *   DATABASE_URL="$TEST_DATABASE_URL" npx next start -p 3002
 *
 * testDb().collection(name) has the few lookups the tests need (findOne / countDocuments / find / insertMany /
 * deleteMany / indexes) with simple equality filters. Rows come back with snake_case AND camelCase keys and `_id`,
 * so the old test checks read the same. This is test code only — the app uses lib/db/scoped.ts.
 */
import pg from "pg";
import { pgConfig } from "./db-migrate.mjs";

pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v); // "YYYY-MM-DD" stays text, like in the app

const TABLES = {
  user: "user", session: "session", account: "account", verification: "verification", rateLimit: "rate_limit",
};
const snake = (k) => (k === "_id" ? "id" : k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
const camel = (k) => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad name: ${s}`);
  return `"${s}"`;
};

/** The test database URL, or exit with a clear message (never prints the value). */
export function testDatabaseUrl(env) {
  if (env.VERCEL === "1") {
    console.error("Refusing to run: test scripts never run on Vercel.");
    process.exit(1);
  }
  const raw = (env.TEST_DATABASE_URL ?? "").trim();
  if (!raw) {
    console.error(
      "Refusing to run: set TEST_DATABASE_URL — a TEST database only (local: node scripts/pg-local.mjs, or a Neon\n" +
        'branch with a database whose name ends with "_test"). The app\'s DATABASE_URL is never used to delete data.',
    );
    process.exit(1);
  }
  const c = pgConfig(raw);
  if (c.problem) {
    console.error(`Refusing to run: TEST_DATABASE_URL ${c.problem}.`);
    process.exit(1);
  }
  const dbName = decodeURIComponent(new URL(raw).pathname.slice(1));
  if (!c.local && !/_test$/.test(dbName)) {
    console.error('Refusing to run: a cloud TEST_DATABASE_URL must point to a database whose name ends with "_test".');
    process.exit(1);
  }
  if (raw === (env.DATABASE_URL ?? "").trim() && !c.local) {
    console.error("Refusing to run: TEST_DATABASE_URL is the same as DATABASE_URL (the app's database).");
    process.exit(1);
  }
  return raw;
}

function decorate(row) {
  if (!row) return row;
  const out = { ...row, _id: row.id };
  for (const [k, v] of Object.entries(row)) if (k.includes("_")) out[camel(k)] ??= v;
  return out;
}

export function testDb(raw) {
  const c = pgConfig(raw);
  const pool = new pg.Pool({ connectionString: c.connectionString, enableChannelBinding: c.enableChannelBinding, max: 3 });
  const where = (filter = {}) => {
    const keys = Object.keys(filter);
    const params = keys.map((k) => filter[k]);
    const sql = keys.length ? ` where ${keys.map((k, i) => `${ident(snake(k))} = $${i + 1}`).join(" and ")}` : "";
    return { sql, params };
  };
  const orderBy = (sort) =>
    sort ? ` order by ${Object.entries(sort).map(([k, d]) => `${ident(snake(k))} ${d < 0 ? "desc" : "asc"}`).join(", ")}` : "";
  return {
    query: (text, params) => pool.query(text, params),
    collection(name) {
      const table = ident(TABLES[name] ?? name);
      return {
        async findOne(filter, opts = {}) {
          const w = where(filter);
          const r = await pool.query(`select * from ${table}${w.sql}${orderBy(opts.sort)} limit 1`, w.params);
          return decorate(r.rows[0]) ?? null;
        },
        async countDocuments(filter) {
          const w = where(filter);
          return (await pool.query(`select count(*)::int as n from ${table}${w.sql}`, w.params)).rows[0].n;
        },
        find(filter, opts = {}) {
          return {
            toArray: async () => {
              const w = where(filter);
              return (await pool.query(`select * from ${table}${w.sql}${orderBy(opts.sort)}`, w.params)).rows.map(decorate);
            },
          };
        },
        async insertMany(docs) {
          for (const d of docs) {
            const keys = Object.keys(d).map(snake);
            const vals = Object.values(d).map((v) => (v && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v));
            await pool.query(`insert into ${table} (${keys.map(ident).join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, vals);
          }
        },
        async deleteMany(filter) {
          const w = where(filter);
          return (await pool.query(`delete from ${table}${w.sql}`, w.params)).rowCount;
        },
        async indexes() {
          const r = await pool.query("select indexname as name from pg_indexes where schemaname = 'public' and tablename = $1", [TABLES[name] ?? name]);
          return r.rows;
        },
      };
    },
    /** The tables (like MongoDB's listCollections: [{ name }]). */
    listCollections: () => ({
      toArray: async () => (await pool.query("select tablename as name from pg_tables where schemaname = 'public'")).rows,
    }),
    /** Deletes ALL rows of the test database (tables stay). Only ever a test database (checked above). */
    async wipe() {
      const r = await pool.query("select tablename from pg_tables where schemaname = 'public'");
      if (r.rows.length) await pool.query(`truncate ${r.rows.map((x) => ident(x.tablename)).join(", ")} cascade`);
    },
    close: () => pool.end(),
  };
}
