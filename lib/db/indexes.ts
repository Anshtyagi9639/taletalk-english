import "server-only";
import type { Db, IndexDescription } from "mongodb";

/**
 * Every app collection (same names as the old Supabase tables) and its indexes.
 * Every document has `_id` (a uuid string) and `user_id` (the owner). Every query
 * goes through lib/db/scoped.ts, which always adds `user_id` — this replaces Supabase RLS.
 *
 * Login collections (`user`, `session`, `account`, `verification`, `rateLimit`)
 * belong to Better Auth, which creates its own indexes.
 */
export const COLLECTIONS = [
  "profiles",
  "books",
  "chapters",
  "reading_progress",
  "saved_words",
  "mistakes",
  "conversations",
  "saved_phrases",
  "interview_sessions",
  "answer_bank",
  "daily_plan",
  "practice_log",
  "ai_usage",
  "friend_chats",
  "watch_items",
  "youtube_tokens",
] as const;
export type CollectionName = (typeof COLLECTIONS)[number];

/** Case-insensitive compare ("Hello" = "hello") for unique words and phrases. */
const CASELESS = { locale: "en", strength: 2 } as const;

export const INDEXES: Record<CollectionName, IndexDescription[]> = {
  profiles: [{ key: { user_id: 1 }, unique: true, name: "user_unique" }],
  books: [
    { key: { user_id: 1, created_at: -1 }, name: "user_created" },
    // One copy of each Gutenberg book / Open Library work per user.
    { key: { user_id: 1, gutenberg_id: 1 }, unique: true, partialFilterExpression: { gutenberg_id: { $type: "number" } }, name: "user_gutenberg_unique" },
    { key: { user_id: 1, external_url: 1 }, partialFilterExpression: { external_url: { $type: "string" } }, name: "user_external_url" },
  ],
  chapters: [
    { key: { book_id: 1, number: 1 }, unique: true, name: "book_number_unique" },
    { key: { user_id: 1, book_id: 1 }, name: "user_book" },
    // "Search inside my books" (English stemming, like the old Postgres search). Title counts more.
    { key: { user_id: 1, title: "text", content: "text" }, weights: { title: 4, content: 1 }, default_language: "english", name: "user_text" },
  ],
  reading_progress: [
    { key: { user_id: 1, book_id: 1 }, unique: true, name: "user_book_unique" },
    { key: { user_id: 1, status: 1, updated_at: -1 }, name: "user_status_updated" },
  ],
  saved_words: [
    { key: { user_id: 1, word: 1 }, unique: true, collation: CASELESS, name: "user_word_unique" },
    { key: { user_id: 1, next_review_date: 1 }, name: "user_review" },
  ],
  mistakes: [{ key: { user_id: 1, created_at: -1 }, name: "user_created" }],
  conversations: [{ key: { user_id: 1, updated_at: -1 }, name: "user_updated" }],
  saved_phrases: [
    { key: { user_id: 1, phrase: 1 }, unique: true, collation: CASELESS, name: "user_phrase_unique" },
    { key: { user_id: 1, created_at: -1 }, name: "user_created" },
  ],
  interview_sessions: [{ key: { user_id: 1, created_at: -1 }, name: "user_created" }],
  answer_bank: [{ key: { user_id: 1, updated_at: -1 }, name: "user_updated" }],
  daily_plan: [{ key: { user_id: 1, date: 1 }, unique: true, name: "user_date_unique" }],
  practice_log: [
    { key: { user_id: 1, feature: 1, date: 1 }, unique: true, name: "user_feature_date_unique" },
    { key: { user_id: 1, date: 1 }, name: "user_date" },
  ],
  // Talk to a Friend: one document per chat (messages inside). No audio is ever stored.
  friend_chats: [{ key: { user_id: 1, updated_at: -1 }, name: "user_updated" }],
  // Watch & Read: one saved transcript per video (video id + text only; never video files).
  watch_items: [
    { key: { user_id: 1, video_id: 1 }, unique: true, name: "user_video_unique" },
    { key: { user_id: 1, updated_at: -1 }, name: "user_updated" },
  ],
  // Short-lived Google access tokens for "import my own captions" (deleted when they expire, never sent to the browser).
  youtube_tokens: [
    { key: { user_id: 1 }, unique: true, name: "user_unique" },
    { key: { expires_at: 1 }, expireAfterSeconds: 0, name: "expire_at" },
  ],
  ai_usage: [
    { key: { user_id: 1, created_at: -1 }, name: "user_created" },
    // Usage rows are only needed for limits and the monthly count: delete them after 180 days
    // (keeps the 512 MB free cluster small).
    { key: { created_at: 1 }, expireAfterSeconds: 180 * 24 * 3600, name: "expire_180d" },
  ],
};

/** Creates missing indexes (an existing identical index is a no-op). */
export async function ensureIndexes(db: Db) {
  await Promise.all(
    COLLECTIONS.map((name) => db.collection(name).createIndexes(INDEXES[name])),
  );
}
