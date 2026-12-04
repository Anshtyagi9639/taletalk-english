import "server-only";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { isUuid, readyAnd } from "@/lib/books/queries";
import { out } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";
import { BROWSER_VOICE, isValidVoice, SPEEDS } from "@/lib/voices";

export type ReaderChapter = {
  book: { id: string; title: string; author: string | null; chapter_count: number };
  chapter: { id: string; number: number; title: string; content: string; word_count: number };
  /** All chapter titles in order (for the chapter picker). */
  chapterTitles: string[];
  /** Where I stopped last time in THIS chapter (paragraph index), or null. */
  resumeAt: number | null;
};

/** One chapter for the Reader. Null if the book or chapter does not exist. */
export async function getReaderChapter(bookId: string, number: number): Promise<ReaderChapter | null> {
  if (!isUuid(bookId) || !Number.isInteger(number) || number < 1) return null;
  const db = await requireUserDb();

  const ch = db.chapters.t;
  const [book, chapter, progress, titles] = await Promise.all([
    db.books.findOne({ where: readyAnd(eq(db.books.t.id, bookId)), columns: ["title", "author", "chapter_count"] }),
    db.chapters.findOne({ where: and(eq(ch.book_id, bookId), eq(ch.number, number)), columns: ["number", "title", "content", "word_count"] }),
    db.reading_progress.findOne({ where: eq(db.reading_progress.t.book_id, bookId), columns: ["chapter_id", "position"] }),
    db.chapters.find({ where: eq(ch.book_id, bookId), columns: ["title"], orderBy: asc(ch.number), limit: 1000 }),
  ]);
  if (!book || !chapter) return null;

  return {
    book: out<ReaderChapter["book"]>(book),
    chapter: out<ReaderChapter["chapter"]>(chapter),
    chapterTitles: titles.map((c) => c.title),
    resumeAt: progress && progress.chapter_id === chapter.id ? progress.position : null,
  };
}

export type ContinueItem = {
  bookId: string;
  title: string;
  author: string | null;
  coverUrl: string | null;
  percent: number;
  chapterNumber: number;
  chapterTitle: string | null;
};

/** Books I am reading now, most recent first (for "Continue reading"). */
export async function getContinueReading(limit = 5): Promise<ContinueItem[]> {
  const db = await requireUserDb();
  const rp = db.reading_progress.t;
  const rows = await db.reading_progress.find({
    where: eq(rp.status, "reading"),
    columns: ["book_id", "chapter_id", "percent"],
    orderBy: desc(rp.updated_at),
    limit,
  });
  if (rows.length === 0) return [];
  const chapterIds = rows.map((r) => r.chapter_id).filter((id): id is string => Boolean(id));
  const [books, chapters] = await Promise.all([
    db.books.find({ where: readyAnd(inArray(db.books.t.id, rows.map((r) => r.book_id))), columns: ["title", "author", "cover_url"] }),
    chapterIds.length ? db.chapters.find({ where: inArray(db.chapters.t.id, chapterIds), columns: ["number", "title"] }) : Promise.resolve([]),
  ]);
  const bookById = new Map(books.map((b) => [b.id, b]));
  const chapterById = new Map(chapters.map((c) => [c.id, c]));
  return rows
    .filter((r) => bookById.has(r.book_id))
    .map((r) => {
      const b = bookById.get(r.book_id)!;
      const c = r.chapter_id ? chapterById.get(r.chapter_id) : undefined;
      return {
        bookId: r.book_id,
        title: b.title,
        author: b.author ?? null,
        coverUrl: b.cover_url ?? null,
        percent: Number(r.percent ?? 0),
        chapterNumber: c?.number ?? 1,
        chapterTitle: c?.title ?? null,
      };
    });
}

/** My "Listen" settings from my profile (voice + speed). */
export async function getVoicePrefs(): Promise<{ voice: string; speed: number }> {
  const db = await requireUserDb();
  const data = await db.profiles.findOne({ columns: ["voice", "tts_speed"] });
  const voice = isValidVoice(data?.voice ?? "") ? (data!.voice as string) : BROWSER_VOICE;
  const speed = SPEEDS.find((s) => s === Number(data?.tts_speed)) ?? 1;
  return { voice, speed };
}

/** Chapter number to open for a book: where I stopped, or chapter 1. */
export async function getResumeChapterNumber(bookId: string): Promise<number> {
  if (!isUuid(bookId)) return 1;
  const db = await requireUserDb();
  const progress = await db.reading_progress.findOne({ where: eq(db.reading_progress.t.book_id, bookId), columns: ["chapter_id"] });
  if (!progress?.chapter_id) return 1;
  const chapter = await db.chapters.findOne({ where: eq(db.chapters.t.id, progress.chapter_id), columns: ["number"] });
  return chapter?.number ?? 1;
}
