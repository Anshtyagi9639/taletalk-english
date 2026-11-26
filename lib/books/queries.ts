import "server-only";
import type { Document } from "mongodb";
import { out, outAll } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";
import type { BookSource, Level, LibraryBook, ReadingStatus } from "./types";

/** True for a valid database id (uuid). Stops bad URLs before they reach the database. */
export function isUuid(id: string) {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Books that are fully saved (an upload that is still sending its chapters is hidden). */
export const READY_BOOK = { upload_pending: { $ne: true } };

/** The fields the Library grid needs (never the big ones). */
export const BOOK_PROJECTION = {
  title: 1, author: 1, cover_url: 1, source: 1, level: 1, genre: 1, word_count: 1, chapter_count: 1, created_at: 1,
} as const;

type Progress = { status: ReadingStatus; percent: number };

/** Book id → my reading status and %. */
export async function progressByBook(bookIds?: string[]): Promise<Map<string, Progress>> {
  const db = await requireUserDb();
  const rows = await db.reading_progress
    .find(bookIds ? { book_id: { $in: bookIds } } : {}, { projection: { book_id: 1, status: 1, percent: 1 } })
    .toArray();
  return new Map(rows.map((r) => [r.book_id as string, { status: r.status as ReadingStatus, percent: Number(r.percent ?? 0) }]));
}

function toLibraryBook(doc: Document, progress?: Progress): LibraryBook {
  const b = out<Omit<LibraryBook, "status" | "percent">>(doc);
  return { ...b, status: progress?.status ?? "want", percent: Number(progress?.percent ?? 0) };
}

/** All books in my library, newest first. */
export async function getLibraryBooks(): Promise<LibraryBook[]> {
  const db = await requireUserDb();
  const [books, progress] = await Promise.all([
    db.books.find(READY_BOOK, { projection: BOOK_PROJECTION, sort: { created_at: -1 } }).toArray(),
    progressByBook(),
  ]);
  return books.map((b) => toLibraryBook(b, progress.get(b._id as unknown as string)));
}

/** Gutenberg ids already in my library (to show "Added" in search). */
export async function getMyGutenbergIds(): Promise<number[]> {
  const db = await requireUserDb();
  const rows = await db.books.find({ gutenberg_id: { $type: "number" } }, { projection: { gutenberg_id: 1 } }).toArray();
  return rows.map((r) => r.gutenberg_id as number);
}

export type ChapterListItem = { id: string; number: number; title: string; word_count: number };

export type BookDetails = LibraryBook & {
  summary: string | null;
  gutenberg_id: number | null;
  is_public_domain: boolean;
  external_url: string | null;
  published_year: number | null;
  level_reason: string | null;
  chapters: ChapterListItem[];
};

/** One book with its chapter list (titles only, no text). Null if not found. */
export async function getBookDetails(id: string): Promise<BookDetails | null> {
  if (!isUuid(id)) return null;
  const db = await requireUserDb();
  const [book, chapters, progress] = await Promise.all([
    db.books.findOne({ _id: id, ...READY_BOOK }, {
      projection: { ...BOOK_PROJECTION, summary: 1, gutenberg_id: 1, is_public_domain: 1, external_url: 1, published_year: 1, level_reason: 1 },
    }),
    db.chapters.find({ book_id: id }, { projection: { number: 1, title: 1, word_count: 1 }, sort: { number: 1 } }).toArray(),
    progressByBook([id]),
  ]);
  if (!book) return null;
  const extra = out<Omit<BookDetails, keyof LibraryBook | "chapters">>(book);
  return {
    summary: extra.summary ?? null,
    gutenberg_id: extra.gutenberg_id ?? null,
    is_public_domain: Boolean(extra.is_public_domain),
    external_url: extra.external_url ?? null,
    published_year: extra.published_year ?? null,
    level_reason: extra.level_reason ?? null,
    ...toLibraryBook(book, progress.get(id)),
    chapters: outAll<ChapterListItem>(chapters),
  };
}

/** Narrow helper types for inserts. */
export type NewBook = {
  title: string;
  author: string | null;
  cover_url: string | null;
  source: BookSource;
  level: Level | null;
  genre: string | null;
  is_public_domain: boolean;
  gutenberg_id?: number | null;
  summary?: string | null;
  external_url?: string | null;
  published_year?: number | null;
  level_reason?: string | null;
};
