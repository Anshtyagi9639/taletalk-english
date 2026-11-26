import "server-only";
import { isUuid, READY_BOOK } from "@/lib/books/queries";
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

  const [book, chapter, progress, titles] = await Promise.all([
    db.books.findOne({ _id: bookId, ...READY_BOOK }, { projection: { title: 1, author: 1, chapter_count: 1 } }),
    db.chapters.findOne({ book_id: bookId, number }, { projection: { number: 1, title: 1, content: 1, word_count: 1 } }),
    db.reading_progress.findOne({ book_id: bookId }, { projection: { chapter_id: 1, position: 1 } }),
    db.chapters.find({ book_id: bookId }, { projection: { _id: 0, title: 1 }, sort: { number: 1 }, limit: 1000 }).toArray(),
  ]);
  if (!book || !chapter) return null;

  return {
    book: out<ReaderChapter["book"]>(book),
    chapter: out<ReaderChapter["chapter"]>(chapter),
    chapterTitles: titles.map((c) => c.title as string),
    resumeAt: progress && progress.chapter_id === chapter._id ? (progress.position as number) : null,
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
  const rows = await db.reading_progress
    .find({ status: "reading" }, { projection: { book_id: 1, chapter_id: 1, percent: 1 }, sort: { updated_at: -1 }, limit })
    .toArray();
  if (rows.length === 0) return [];
  const [books, chapters] = await Promise.all([
    db.books.find({ _id: { $in: rows.map((r) => r.book_id) }, ...READY_BOOK }, { projection: { title: 1, author: 1, cover_url: 1 } }).toArray(),
    db.chapters.find({ _id: { $in: rows.map((r) => r.chapter_id).filter(Boolean) } }, { projection: { number: 1, title: 1 } }).toArray(),
  ]);
  const bookById = new Map(books.map((b) => [b._id as unknown as string, b]));
  const chapterById = new Map(chapters.map((c) => [c._id as unknown as string, c]));
  return rows
    .filter((r) => bookById.has(r.book_id))
    .map((r) => {
      const b = bookById.get(r.book_id)!;
      const c = chapterById.get(r.chapter_id);
      return {
        bookId: r.book_id as string,
        title: b.title as string,
        author: (b.author as string | null) ?? null,
        coverUrl: (b.cover_url as string | null) ?? null,
        percent: Number(r.percent ?? 0),
        chapterNumber: (c?.number as number | undefined) ?? 1,
        chapterTitle: (c?.title as string | undefined) ?? null,
      };
    });
}

/** My "Listen" settings from my profile (voice + speed). */
export async function getVoicePrefs(): Promise<{ voice: string; speed: number }> {
  const db = await requireUserDb();
  const data = await db.profiles.findOne({}, { projection: { voice: 1, tts_speed: 1 } });
  const voice = isValidVoice(data?.voice ?? "") ? (data!.voice as string) : BROWSER_VOICE;
  const speed = SPEEDS.find((s) => s === Number(data?.tts_speed)) ?? 1;
  return { voice, speed };
}

/** Chapter number to open for a book: where I stopped, or chapter 1. */
export async function getResumeChapterNumber(bookId: string): Promise<number> {
  if (!isUuid(bookId)) return 1;
  const db = await requireUserDb();
  const progress = await db.reading_progress.findOne({ book_id: bookId }, { projection: { chapter_id: 1 } });
  if (!progress?.chapter_id) return 1;
  const chapter = await db.chapters.findOne({ _id: progress.chapter_id }, { projection: { number: 1 } });
  return (chapter?.number as number | undefined) ?? 1;
}
