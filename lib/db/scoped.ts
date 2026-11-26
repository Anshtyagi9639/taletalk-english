import "server-only";
import type {
  AggregateOptions,
  BulkWriteOptions,
  Collection,
  CountDocumentsOptions,
  DeleteOptions,
  Document,
  FindOneAndUpdateOptions,
  FindOptions,
  InsertOneOptions,
  UpdateFilter,
  UpdateOptions,
} from "mongodb";
import { COLLECTIONS, type CollectionName } from "./indexes";
import { getDb } from "./mongo";

/**
 * A collection that can only touch ONE user's documents.
 * Every filter gets `user_id: <me>` and every new document gets my `user_id`, a uuid `_id`
 * and `created_at`. This is how we keep "users can only see their own rows" without RLS.
 * Never use a raw collection for user data — always go through `userDb()`.
 */
export type Scoped = ReturnType<typeof scope>;

type Filter = Document;

function scope(col: Collection<Document>, userId: string) {
  const mine = (filter: Filter = {}): Filter => ({ ...filter, user_id: userId });
  /** Owner + defaults for a new document. Callers cannot change the owner. */
  const stamp = (doc: Document): Document => {
    const now = new Date();
    return { _id: crypto.randomUUID(), created_at: now, ...doc, user_id: userId };
  };
  /** An update can never move a document to another user. */
  const safeUpdate = (update: UpdateFilter<Document>): UpdateFilter<Document> => {
    const set = { ...(update.$set as Document | undefined) };
    delete set.user_id;
    delete set._id;
    const out = { ...update } as UpdateFilter<Document>;
    if (update.$set) out.$set = set;
    // Upserts create the document with my user_id (from the filter).
    return out;
  };

  return {
    userId,
    find: (filter?: Filter, options?: FindOptions) => col.find(mine(filter), options),
    findOne: (filter?: Filter, options?: FindOptions) => col.findOne(mine(filter), options),
    countDocuments: (filter?: Filter, options?: CountDocumentsOptions) => col.countDocuments(mine(filter), options),
    insertOne: async (doc: Document, options?: InsertOneOptions) => {
      const full = stamp(doc);
      await col.insertOne(full, options);
      return full._id as string;
    },
    insertMany: async (docs: Document[], options?: BulkWriteOptions) => {
      const full = docs.map(stamp);
      if (full.length) await col.insertMany(full, options);
      return full.map((d) => d._id as string);
    },
    updateOne: (filter: Filter, update: UpdateFilter<Document>, options?: UpdateOptions) =>
      col.updateOne(mine(filter), withUpsertDefaults(safeUpdate(update), options), options),
    updateMany: (filter: Filter, update: UpdateFilter<Document>, options?: UpdateOptions) =>
      col.updateMany(mine(filter), safeUpdate(update), options),
    findOneAndUpdate: (filter: Filter, update: UpdateFilter<Document>, options: FindOneAndUpdateOptions = {}) =>
      col.findOneAndUpdate(mine(filter), withUpsertDefaults(safeUpdate(update), options), options),
    deleteOne: (filter: Filter, options?: DeleteOptions) => col.deleteOne(mine(filter), options),
    deleteMany: (filter: Filter, options?: DeleteOptions) => col.deleteMany(mine(filter), options),
    /** The first stage is always "only my documents". */
    aggregate: (pipeline: Document[], options?: AggregateOptions) => col.aggregate([{ $match: { user_id: userId } }, ...pipeline], options),
  };
}

/** When an upsert inserts a new document, give it a uuid `_id` and `created_at`. */
function withUpsertDefaults(update: UpdateFilter<Document>, options?: { upsert?: boolean }) {
  if (!options?.upsert) return update;
  const onInsert = { _id: crypto.randomUUID(), created_at: new Date(), ...(update.$setOnInsert as Document | undefined) };
  return { ...update, $setOnInsert: onInsert };
}

export type UserDb = Record<CollectionName, Scoped> & { userId: string };

/** All app collections, limited to one user. */
export async function userDbFor(userId: string): Promise<UserDb> {
  if (!userId) throw new Error("userDbFor: missing user id");
  const db = await getDb();
  const out = { userId } as UserDb;
  for (const name of COLLECTIONS) out[name] = scope(db.collection(name), userId);
  return out;
}

// ---------------------------------------------------------------------------
// Turning documents into plain objects for the UI
// ---------------------------------------------------------------------------

/** `_id` → `id`, Dates → ISO strings, and no `user_id`. Safe to pass to client components. */
export function out<T = Document>(doc: Document): T {
  const { _id, user_id: _owner, ...rest } = doc;
  void _owner;
  const res: Document = { id: _id };
  for (const [k, v] of Object.entries(rest)) res[k] = v instanceof Date ? v.toISOString() : v;
  return res as T;
}

export function outAll<T = Document>(docs: Document[]): T[] {
  return docs.map((d) => out<T>(d));
}

/** True for MongoDB's "duplicate key" error (a unique index said no). */
export function isDuplicate(err: unknown) {
  return (err as { code?: number })?.code === 11000;
}
