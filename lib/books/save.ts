import "server-only";
import type { UserDb } from "@/lib/db/scoped";
import type { NewBook } from "./queries";
import type { ChapterDraft } from "./types";

/** How many chapters we write to the database in one go. */
const BATCH = 50;

/** Chapter documents for a book (numbered from `firstNumber`). */
export function chapterDocs(bookId: string, chapters: ChapterDraft[], firstNumber = 1) {
  return chapters.map((c, j) => ({
    book_id: bookId,
    number: firstNumber + j,
    title: c.title.slice(0, 300),
    content: c.content,
    word_count: c.wordCount,
  }));
}

/** Deletes a book and everything that belongs to it (my documents only). */
export async function deleteBookData(db: UserDb, bookId: string) {
  await Promise.all([
    db.chapters.deleteMany({ book_id: bookId }),
    db.reading_progress.deleteMany({ book_id: bookId }),
    // Like "on delete set null" before: keep the plan / word, forget the book.
    db.daily_plan.updateMany({ story_book_id: bookId }, { $set: { story_book_id: null } }),
    db.daily_plan.updateMany({ backup_book_id: bookId }, { $set: { backup_book_id: null } }),
    db.saved_words.updateMany({ source_book_id: bookId }, { $set: { source_book_id: null } }),
  ]);
  await db.books.deleteOne({ _id: bookId });
}

/**
 * Saves a book and all its chapters for the logged-in user.
 * If saving a chapter fails, the half-saved book is removed again.
 * Returns the new book id.
 */
export async function saveBookWithChapters(db: UserDb, book: NewBook, chapters: ChapterDraft[]): Promise<string> {
  const wordCount = chapters.reduce((sum, c) => sum + c.wordCount, 0);
  const bookId = await db.books.insertOne({ ...book, word_count: wordCount, chapter_count: chapters.length });
  try {
    const docs = chapterDocs(bookId, chapters);
    for (let i = 0; i < docs.length; i += BATCH) await db.chapters.insertMany(docs.slice(i, i + BATCH));
    await addProgressRow(db, bookId);
  } catch (err) {
    await deleteBookData(db, bookId).catch(() => {});
    throw err;
  }
  return bookId;
}

/** A new book starts in "Want to read". */
export async function addProgressRow(db: UserDb, bookId: string) {
  await db.reading_progress.updateOne(
    { book_id: bookId },
    { $setOnInsert: { chapter_id: null, position: 0, percent: 0, status: "want", minutes: 0, updated_at: new Date() } },
    { upsert: true },
  );
}
