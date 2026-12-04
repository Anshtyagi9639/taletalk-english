import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * The PostgreSQL schema (Neon). Same tables and ids as the old MongoDB collections:
 * - every id is a uuid STRING (`text`), kept exactly when data is copied from MongoDB;
 * - every app table has `user_id` → "user".id (deleting a user deletes their rows);
 * - every user query goes through lib/db/scoped.ts, which always adds `user_id = <me>`.
 * Column names are snake_case (as before); Better Auth's tables keep its own field names in camelCase
 * (TypeScript keys) mapped to snake_case columns.
 *
 * Change this file → `npm run db:generate` (writes a new SQL file in drizzle/) → review it → `npm run db:migrate`.
 */

const id = () => text("id").primaryKey();
const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();
/** A calendar day "YYYY-MM-DD" (my local date). Read and written as a string: no time zone shifts. */
const day = (name: string) => date(name, { mode: "string" });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

// ---------------------------------------------------------------------------
// Login (Better Auth). Field names = Better Auth's; see https://better-auth.com/docs/concepts/database
// ---------------------------------------------------------------------------

export const user = pgTable("user", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

const owner = () => text("user_id").notNull().references(() => user.id, { onDelete: "cascade" });

export const session = pgTable(
  "session",
  {
    id: id(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: owner(),
  },
  (t) => [index("session_user_id_idx").on(t.userId)],
);

export const account = pgTable(
  "account",
  {
    id: id(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: owner(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    /** Better Auth's password hash (never the password). */
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);

/** Login rate limits (per IP + path). Short-lived; never copied from MongoDB. */
export const rateLimit = pgTable("rate_limit", {
  id: id(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// App data (one owner per row)
// ---------------------------------------------------------------------------

export const profiles = pgTable("profiles", {
  id: id(),
  user_id: owner().unique(),
  level: text("level"),
  interests: text("interests").array(),
  daily_goal_minutes: integer("daily_goal_minutes"),
  hindi_help: boolean("hindi_help"),
  placement_done: boolean("placement_done"),
  interview_role: text("interview_role"),
  interview_topics: text("interview_topics").array(),
  experience_level: text("experience_level"),
  voice: text("voice"),
  tts_speed: doublePrecision("tts_speed"),
  created_at: createdAt(),
  updated_at: updatedAt(),
});

export const books = pgTable(
  "books",
  {
    id: id(),
    user_id: owner(),
    title: text("title").notNull(),
    author: text("author"),
    cover_url: text("cover_url"),
    /** gutenberg | upload | ai | info_only */
    source: text("source").notNull(),
    level: text("level"),
    genre: text("genre"),
    is_public_domain: boolean("is_public_domain").notNull().default(false),
    gutenberg_id: integer("gutenberg_id"),
    summary: text("summary"),
    external_url: text("external_url"),
    published_year: integer("published_year"),
    level_reason: text("level_reason"),
    word_count: integer("word_count").notNull().default(0),
    chapter_count: integer("chapter_count").notNull().default(0),
    /** True while an upload is still sending its chapters (hidden from the Library). */
    upload_pending: boolean("upload_pending").notNull().default(false),
    created_at: createdAt(),
  },
  (t) => [
    index("books_user_created_idx").on(t.user_id, t.created_at.desc()),
    // One copy of each Gutenberg book per user.
    uniqueIndex("books_user_gutenberg_uidx").on(t.user_id, t.gutenberg_id).where(sql`${t.gutenberg_id} is not null`),
    index("books_user_external_url_idx").on(t.user_id, t.external_url).where(sql`${t.external_url} is not null`),
  ],
);

export const chapters = pgTable(
  "chapters",
  {
    id: id(),
    user_id: owner(),
    book_id: text("book_id").notNull().references(() => books.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    word_count: integer("word_count").notNull().default(0),
    /** Cached AI chapter check (made once per chapter). */
    summary: text("summary"),
    questions: jsonb("questions"),
    key_words: jsonb("key_words"),
    created_at: createdAt(),
    /** "Search inside my books": English stemming; the title counts more than the text. */
    search: tsvector("search").generatedAlwaysAs(
      (): ReturnType<typeof sql> =>
        sql`setweight(to_tsvector('english', coalesce(${chapters.title}, '')), 'A') || setweight(to_tsvector('english', coalesce(${chapters.content}, '')), 'D')`,
    ),
  },
  (t) => [
    uniqueIndex("chapters_book_number_uidx").on(t.book_id, t.number),
    index("chapters_user_book_idx").on(t.user_id, t.book_id),
    index("chapters_search_idx").using("gin", t.search),
  ],
);

export const reading_progress = pgTable(
  "reading_progress",
  {
    id: id(),
    user_id: owner(),
    book_id: text("book_id").notNull().references(() => books.id, { onDelete: "cascade" }),
    chapter_id: text("chapter_id").references(() => chapters.id, { onDelete: "set null" }),
    position: integer("position").notNull().default(0),
    percent: doublePrecision("percent").notNull().default(0),
    /** want | reading | finished */
    status: text("status").notNull().default("want"),
    minutes: integer("minutes").notNull().default(0),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    uniqueIndex("reading_progress_user_book_uidx").on(t.user_id, t.book_id),
    index("reading_progress_user_status_idx").on(t.user_id, t.status, t.updated_at.desc()),
  ],
);

export const saved_words = pgTable(
  "saved_words",
  {
    id: id(),
    user_id: owner(),
    word: text("word").notNull(),
    meaning: text("meaning").notNull(),
    example: text("example"),
    phonetic: text("phonetic"),
    hindi: text("hindi"),
    sentence: text("sentence"),
    source_book_id: text("source_book_id").references(() => books.id, { onDelete: "set null" }),
    next_review_date: day("next_review_date").notNull(),
    interval_days: integer("interval_days").notNull().default(1),
    review_count: integer("review_count").notNull().default(0),
    created_at: createdAt(),
  },
  (t) => [
    // "Hello" and "hello" are the same word.
    uniqueIndex("saved_words_user_word_uidx").on(t.user_id, sql`lower(${t.word})`),
    index("saved_words_user_review_idx").on(t.user_id, t.next_review_date),
  ],
);

export const mistakes = pgTable(
  "mistakes",
  {
    id: id(),
    user_id: owner(),
    wrong: text("wrong").notNull(),
    right: text("right").notNull(),
    reason: text("reason"),
    type: text("type").notNull(),
    source_feature: text("source_feature").notNull(),
    review_count: integer("review_count").notNull().default(0),
    correct_count: integer("correct_count").notNull().default(0),
    last_reviewed_at: timestamp("last_reviewed_at", { withTimezone: true }),
    created_at: createdAt(),
  },
  (t) => [index("mistakes_user_created_idx").on(t.user_id, t.created_at.desc())],
);

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    user_id: owner(),
    kind: text("kind").notNull(),
    topic: text("topic").notNull(),
    title: text("title").notNull(),
    /** The chat (messages with corrections and suggestions), in order. */
    messages: jsonb("messages").notNull().default(sql`'[]'::jsonb`),
    summary: jsonb("summary"),
    ended: boolean("ended").notNull().default(false),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [index("conversations_user_updated_idx").on(t.user_id, t.updated_at.desc())],
);

export const saved_phrases = pgTable(
  "saved_phrases",
  {
    id: id(),
    user_id: owner(),
    situation: text("situation").notNull(),
    phrase: text("phrase").notNull(),
    usage_note: text("usage_note"),
    created_at: createdAt(),
  },
  (t) => [
    uniqueIndex("saved_phrases_user_phrase_uidx").on(t.user_id, sql`lower(${t.phrase})`),
    index("saved_phrases_user_created_idx").on(t.user_id, t.created_at.desc()),
  ],
);

export const interview_sessions = pgTable(
  "interview_sessions",
  {
    id: id(),
    user_id: owner(),
    mode: text("mode").notNull(),
    role: text("role"),
    questions: jsonb("questions").notNull().default(sql`'[]'::jsonb`),
    turns: jsonb("turns").notNull().default(sql`'[]'::jsonb`),
    report: jsonb("report"),
    ended: boolean("ended").notNull().default(false),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [index("interview_sessions_user_created_idx").on(t.user_id, t.created_at.desc())],
);

export const answer_bank = pgTable(
  "answer_bank",
  {
    id: id(),
    user_id: owner(),
    question: text("question").notNull(),
    category: text("category"),
    my_answer: text("my_answer").notNull(),
    improved_answer: text("improved_answer"),
    feedback: text("feedback"),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [index("answer_bank_user_updated_idx").on(t.user_id, t.updated_at.desc())],
);

export const daily_plan = pgTable(
  "daily_plan",
  {
    id: id(),
    user_id: owner(),
    date: day("date").notNull(),
    story_book_id: text("story_book_id").references(() => books.id, { onDelete: "set null" }),
    backup_book_id: text("backup_book_id").references(() => books.id, { onDelete: "set null" }),
    reason: text("reason"),
    completed: boolean("completed").notNull().default(false),
    created_at: createdAt(),
  },
  (t) => [uniqueIndex("daily_plan_user_date_uidx").on(t.user_id, t.date)],
);

export const practice_log = pgTable(
  "practice_log",
  {
    id: id(),
    user_id: owner(),
    feature: text("feature").notNull(),
    date: day("date").notNull(),
    minutes: integer("minutes").notNull().default(0),
    created_at: createdAt(),
  },
  (t) => [
    uniqueIndex("practice_log_user_feature_date_uidx").on(t.user_id, t.feature, t.date),
    index("practice_log_user_date_idx").on(t.user_id, t.date),
  ],
);

/** One row per AI request (limits + monthly count). Rows older than 180 days are deleted (see lib/ai.ts). */
export const ai_usage = pgTable(
  "ai_usage",
  {
    id: id(),
    user_id: owner(),
    feature: text("feature").notNull(),
    model: text("model").notNull(),
    input_tokens: integer("input_tokens").notNull().default(0),
    output_tokens: integer("output_tokens").notNull().default(0),
    audio_seconds: doublePrecision("audio_seconds").notNull().default(0),
    cost_usd: doublePrecision("cost_usd").notNull().default(0),
    created_at: createdAt(),
  },
  (t) => [index("ai_usage_user_created_idx").on(t.user_id, t.created_at.desc()), index("ai_usage_created_idx").on(t.created_at)],
);

/** Talk to a Friend: one row per chat (messages inside). No audio is ever stored. */
export const friend_chats = pgTable(
  "friend_chats",
  {
    id: id(),
    user_id: owner(),
    scenario: text("scenario").notNull(),
    title: text("title").notNull(),
    mode: text("mode").notNull(),
    track: boolean("track").notNull().default(true),
    messages: jsonb("messages").notNull().default(sql`'[]'::jsonb`),
    summary: jsonb("summary"),
    confidence: integer("confidence"),
    ended: boolean("ended").notNull().default(false),
    prompt_version: text("prompt_version"),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [index("friend_chats_user_updated_idx").on(t.user_id, t.updated_at.desc())],
);

/** Watch & Read: one saved transcript per video (video id + text only; never video files). */
export const watch_items = pgTable(
  "watch_items",
  {
    id: id(),
    user_id: owner(),
    video_id: text("video_id").notNull(),
    title: text("title").notNull(),
    source: text("source").notNull(),
    format: text("format").notNull(),
    language: text("language").notNull(),
    cues: jsonb("cues").notNull().default(sql`'[]'::jsonb`),
    timed: boolean("timed").notNull().default(false),
    chars: integer("chars").notNull().default(0),
    summary: jsonb("summary"),
    quiz: jsonb("quiz"),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    uniqueIndex("watch_items_user_video_uidx").on(t.user_id, t.video_id),
    index("watch_items_user_updated_idx").on(t.user_id, t.updated_at.desc()),
  ],
);

/** Short-lived Google access tokens for "import my own captions" (never sent to the browser; expired = unused + deleted). */
export const youtube_tokens = pgTable(
  "youtube_tokens",
  {
    id: id(),
    user_id: owner().unique(),
    access_token: text("access_token").notNull(),
    expires_at: timestamp("expires_at", { withTimezone: true }).notNull(),
    created_at: createdAt(),
  },
  (t) => [index("youtube_tokens_expires_idx").on(t.expires_at)],
);

/** The app tables (each with `user_id`), by name: what lib/db/scoped.ts exposes. */
export const APP_TABLES = {
  profiles,
  books,
  chapters,
  reading_progress,
  saved_words,
  mistakes,
  conversations,
  saved_phrases,
  interview_sessions,
  answer_bank,
  daily_plan,
  practice_log,
  ai_usage,
  friend_chats,
  watch_items,
  youtube_tokens,
} as const;
export type AppTableName = keyof typeof APP_TABLES;

/** Better Auth's tables, under the model names it expects. */
export const AUTH_TABLES = { user, session, account, verification, rateLimit } as const;
