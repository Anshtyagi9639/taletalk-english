import "server-only";
import { eq } from "drizzle-orm";
import type { UserDb } from "@/lib/db/scoped";
import type { NewBook } from "./queries";
import type { ChapterDraft } from "./types";

/** How many chapters we write to the database in one statement. */
const BATCH = 50;

/** Chapter rows for a book (numbered from `firstNumber`). */
export function chapterDocs(bookId: string, chapters: ChapterDraft[], firstNumber = 1) {
  return chapters.map((c, j) => ({
    book_id: bookId,
    number: firstNumber + j,
    title: c.title.slice(0, 300),
    content: c.content,
    word_count: c.wordCount,
  }));
}

/**
 * Deletes one of my books. The database removes its chapters and reading progress (on delete cascade)
 * and forgets the book in daily plans and saved words (on delete set null), like before.
 */
export async function deleteBookData(db: UserDb, bookId: string) {
  await db.books.delete(eq(db.books.t.id, bookId));
}

/**
 * Saves a book and all its chapters for the logged-in user, in ONE transaction:
 * if any chapter fails, nothing is saved. Returns the new book id.
 */
export async function saveBookWithChapters(db: UserDb, book: NewBook, chapters: ChapterDraft[]): Promise<string> {
  const wordCount = chapters.reduce((sum, c) => sum + c.wordCount, 0);
  return db.transaction(async (tx) => {
    const bookId = await tx.books.insert({ ...book, word_count: wordCount, chapter_count: chapters.length });
    const docs = chapterDocs(bookId, chapters);
    for (let i = 0; i < docs.length; i += BATCH) await tx.chapters.insertMany(docs.slice(i, i + BATCH));
    await addProgressRow(tx, bookId);
    return bookId;
  });
}

/** A new book starts in "Want to read" (an existing progress row is kept). */
export async function addProgressRow(db: UserDb, bookId: string) {
  const t = db.reading_progress.t;
  await db.reading_progress.upsert(
    { book_id: bookId, chapter_id: null, position: 0, percent: 0, status: "want", minutes: 0, updated_at: new Date() },
    { target: [t.user_id, t.book_id] },
  );
}
