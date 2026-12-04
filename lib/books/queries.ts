import "server-only";
import { and, asc, desc, eq, inArray, isNotNull, type SQL } from "drizzle-orm";
import { out, outAll } from "@/lib/db/scoped";
import { books as B } from "@/lib/db/schema";
import { requireUserDb } from "@/lib/session";
import type { BookSource, Level, LibraryBook, ReadingStatus } from "./types";

/** True for a valid database id (uuid). Stops bad URLs before they reach the database. */
export function isUuid(id: string) {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Books that are fully saved (an upload that is still sending its chapters is hidden). */
export const READY_BOOK: SQL = eq(B.upload_pending, false);
/** READY_BOOK and another condition. */
export const readyAnd = (where?: SQL): SQL => (where ? and(READY_BOOK, where)! : READY_BOOK);

/** The fields the Library grid needs (never the big ones). */
export const BOOK_PROJECTION = ["title", "author", "cover_url", "source", "level", "genre", "word_count", "chapter_count", "created_at"] as const;

type Progress = { status: ReadingStatus; percent: number };

/** Book id → my reading status and %. */
export async function progressByBook(bookIds?: string[]): Promise<Map<string, Progress>> {
  const db = await requireUserDb();
  if (bookIds && bookIds.length === 0) return new Map();
  const t = db.reading_progress.t;
  const rows = await db.reading_progress.find({ where: bookIds ? inArray(t.book_id, bookIds) : undefined, columns: ["book_id", "status", "percent"] });
  return new Map(rows.map((r) => [r.book_id, { status: r.status as ReadingStatus, percent: Number(r.percent ?? 0) }]));
}

function toLibraryBook(doc: object, progress?: Progress): LibraryBook {
  const b = out<Omit<LibraryBook, "status" | "percent">>(doc);
  return { ...b, status: progress?.status ?? "want", percent: Number(progress?.percent ?? 0) };
}

/** All books in my library, newest first. */
export async function getLibraryBooks(): Promise<LibraryBook[]> {
  const db = await requireUserDb();
  const [books, progress] = await Promise.all([
    db.books.find({ where: READY_BOOK, columns: BOOK_PROJECTION, orderBy: desc(B.created_at) }),
    progressByBook(),
  ]);
  return books.map((b) => toLibraryBook(b, progress.get(b.id)));
}

/** Gutenberg ids already in my library (to show "Added" in search). */
export async function getMyGutenbergIds(): Promise<number[]> {
  const db = await requireUserDb();
  const rows = await db.books.find({ where: isNotNull(B.gutenberg_id), columns: ["gutenberg_id"] });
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
    db.books.findOne({
      where: readyAnd(eq(B.id, id)),
      columns: [...BOOK_PROJECTION, "summary", "gutenberg_id", "is_public_domain", "external_url", "published_year", "level_reason"],
    }),
    db.chapters.find({ where: eq(db.chapters.t.book_id, id), columns: ["number", "title", "word_count"], orderBy: asc(db.chapters.t.number) }),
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
