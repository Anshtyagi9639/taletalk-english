import "server-only";
import { and, count, eq, getTableColumns, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { getDb, type Db } from "./postgres";
import { APP_TABLES, type AppTableName } from "./schema";

export { isDuplicate } from "./postgres";

/**
 * Tables that can only touch ONE user's rows (this replaces Supabase RLS / the old MongoDB wrapper).
 * - every read, update and delete gets `user_id = <me>` added to its WHERE;
 * - every new row gets my `user_id` and a uuid `id`; an update can never change `user_id` or `id`.
 * Never query an app table without going through `userDb()` / `requireUserDb()` / `actionDb()`.
 *
 * Conditions use Drizzle (`eq`, `and`, `gte`, `inArray`, `sql`…) on the table's columns: `db.books.t.title`.
 */

type Tables = typeof APP_TABLES;
type TableOf<K extends AppTableName> = Tables[K];
export type Row<K extends AppTableName> = TableOf<K>["$inferSelect"];
type Insert<K extends AppTableName> = TableOf<K>["$inferInsert"];
/** A new row: no owner (always me). `id` / `created_at` are optional (made for me). */
export type NewRow<K extends AppTableName> = Omit<Insert<K>, "user_id" | "id" | "search"> & { id?: string };
/** Values for an UPDATE: plain values or SQL (e.g. sql`${t.minutes} + 1`). Owner and id cannot be changed. */
export type SetValues<K extends AppTableName> = { [P in keyof Omit<Insert<K>, "user_id" | "id" | "search">]?: Insert<K>[P] | SQL };

type Order = SQL | PgColumn;
type FindOptions<K extends AppTableName, C extends keyof Row<K>> = {
  where?: SQL;
  /** Only these columns (`id` is always included). Default: all (except the search index column). */
  columns?: readonly C[];
  orderBy?: Order | Order[];
  limit?: number;
  offset?: number;
};

/** Columns we never return by default (big, internal). */
const HIDDEN = new Set(["search"]);

function scope<K extends AppTableName>(db: Db, name: K, userId: string) {
  const table = APP_TABLES[name] as TableOf<K>;
  const cols = getTableColumns(table) as Record<string, PgColumn>;
  const owner = cols.user_id;
  const pg = table as unknown as PgTable;
  /** "Only my rows" (+ the caller's condition). */
  const mine = (where?: SQL): SQL => (where ? and(eq(owner, userId), where)! : eq(owner, userId));
  const pick = (columns?: readonly PropertyKey[]) => {
    const keys = columns ? new Set<string>(["id", ...columns.map(String)]) : null;
    return Object.fromEntries(Object.entries(cols).filter(([k]) => (keys ? keys.has(k) : !HIDDEN.has(k))));
  };
  const order = (o?: Order | Order[]) => (o === undefined ? [] : Array.isArray(o) ? o : [o]);
  /** A new row: uuid id, my user_id (a caller can never set someone else's). */
  const stamp = (values: NewRow<K>) => {
    const { user_id: _u, ...rest } = values as Record<string, unknown>;
    void _u;
    return { ...rest, id: (rest.id as string | undefined) ?? crypto.randomUUID(), user_id: userId };
  };
  const safeSet = (set: SetValues<K>) => {
    const { user_id: _u, id: _i, ...rest } = set as Record<string, unknown>;
    void _u;
    void _i;
    return rest;
  };

  return {
    /** The table's columns, for conditions and ordering: `eq(db.books.t.title, "x")`. */
    t: table,
    /** My rows (newest first etc. via `orderBy`). */
    async find<C extends keyof Row<K> = keyof Row<K>>(opts: FindOptions<K, C> = {}): Promise<(Pick<Row<K>, C | ("id" & keyof Row<K>)>)[]> {
      let q = db.select(pick(opts.columns)).from(pg).where(mine(opts.where)).orderBy(...order(opts.orderBy)).$dynamic();
      if (opts.limit !== undefined) q = q.limit(opts.limit);
      if (opts.offset !== undefined) q = q.offset(opts.offset);
      return (await q) as Pick<Row<K>, C | ("id" & keyof Row<K>)>[];
    },
    /** One of my rows, or null. */
    async findOne<C extends keyof Row<K> = keyof Row<K>>(opts: Omit<FindOptions<K, C>, "limit" | "offset"> = {}) {
      const rows = (await db.select(pick(opts.columns)).from(pg).where(mine(opts.where)).orderBy(...order(opts.orderBy)).limit(1)) as Pick<Row<K>, C | ("id" & keyof Row<K>)>[];
      return rows[0] ?? null;
    },
    /** How many of my rows match. */
    async count(where?: SQL): Promise<number> {
      const [r] = await db.select({ n: count() }).from(pg).where(mine(where));
      return Number(r?.n ?? 0);
    },
    /** Custom fields over my rows (sums, counts, json lengths…), optionally grouped. */
    async select<F extends Record<string, SQL | PgColumn>>(
      fields: F,
      opts: { where?: SQL; groupBy?: (SQL | PgColumn)[]; orderBy?: Order | Order[]; limit?: number } = {},
    ) {
      let q = db.select(fields).from(pg).where(mine(opts.where)).$dynamic();
      if (opts.groupBy?.length) q = q.groupBy(...opts.groupBy);
      if (opts.orderBy) q = q.orderBy(...order(opts.orderBy));
      if (opts.limit !== undefined) q = q.limit(opts.limit);
      return (await q) as { [P in keyof F]: F[P] extends SQL<infer T> ? T : F[P] extends PgColumn ? F[P]["_"]["data"] : unknown }[];
    },
    /** Adds a row for me. Returns its id. */
    async insert(values: NewRow<K>): Promise<string> {
      const row = stamp(values);
      await db.insert(pg).values(row as never);
      return row.id;
    },
    /** Adds many rows for me (one statement). Returns their ids. */
    async insertMany(list: NewRow<K>[]): Promise<string[]> {
      const rows = list.map(stamp);
      if (rows.length) await db.insert(pg).values(rows as never[]);
      return rows.map((r) => r.id);
    },
    /** Changes my matching rows. Returns how many rows matched. */
    async update(where: SQL | undefined, set: SetValues<K>): Promise<number> {
      const values = safeSet(set);
      if (Object.keys(values).length === 0) return this.count(where);
      const res = await db.update(pg).set(values as never).where(mine(where));
      return res.rowCount ?? 0;
    },
    /**
     * Insert-or-update on a unique key that includes `user_id` (e.g. [t.user_id, t.book_id]).
     * `set` = what to change when the row exists (omit it: keep the existing row unchanged).
     */
    async upsert(values: NewRow<K>, opts: { target: PgColumn[]; set?: SetValues<K> }): Promise<void> {
      const q = db.insert(pg).values(stamp(values) as never);
      const set = opts.set ? safeSet(opts.set) : {};
      if (Object.keys(set).length) await q.onConflictDoUpdate({ target: opts.target as never, set: set as never });
      else await q.onConflictDoNothing({ target: opts.target as never });
    },
    /** Deletes my matching rows. Returns how many were deleted. */
    async delete(where?: SQL): Promise<number> {
      const res = await db.delete(pg).where(mine(where));
      return res.rowCount ?? 0;
    },
  };
}

export type Scoped<K extends AppTableName> = ReturnType<typeof scope<K>>;
export type UserDb = { [K in AppTableName]: Scoped<K> } & {
  userId: string;
  /** Runs `fn` in ONE transaction (all or nothing), with the same "only my rows" tables. */
  transaction<T>(fn: (tx: UserDb) => Promise<T>): Promise<T>;
};

function build(db: Db, userId: string): UserDb {
  const out = { userId } as UserDb;
  for (const name of Object.keys(APP_TABLES) as AppTableName[]) (out as Record<string, unknown>)[name] = scope(db, name, userId);
  out.transaction = (fn) => db.transaction((tx) => fn(build(tx as unknown as Db, userId)));
  return out;
}

/** All app tables, limited to one user. */
export async function userDbFor(userId: string): Promise<UserDb> {
  if (!userId) throw new Error("userDbFor: missing user id");
  return build(getDb(), userId);
}

// ---------------------------------------------------------------------------
// Turning rows into plain objects for the UI
// ---------------------------------------------------------------------------

/** Dates → ISO strings, and no `user_id`. Safe to pass to client components. */
export function out<T = Record<string, unknown>>(row: object): T {
  const res: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "user_id" || k === "search") continue;
    res[k] = v instanceof Date ? v.toISOString() : v;
  }
  return res as T;
}

export function outAll<T = Record<string, unknown>>(rows: object[]): T[] {
  return rows.map((r) => out<T>(r));
}
