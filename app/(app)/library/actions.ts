"use server";

import { cleanGutenbergText } from "@/lib/books/clean";
import { downloadGutenbergText, getGutenbergMeta } from "@/lib/books/gutenberg";
import { genreFromSubjects, levelFromChapters } from "@/lib/books/levels";
import { isUuid, READY_BOOK } from "@/lib/books/queries";
import { addProgressRow, chapterDocs, deleteBookData, saveBookWithChapters } from "@/lib/books/save";
import { countWords, splitIntoChapters } from "@/lib/books/split";
import { findStarter } from "@/lib/books/starters";
import type { ChapterDraft, ReadingStatus } from "@/lib/books/types";
import { DB_DOWN, isDbDown, logDbError } from "@/lib/db/mongo";
import { isDuplicate } from "@/lib/db/scoped";
import { userDb } from "@/lib/session";

export type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const LOGIN_AGAIN = "Please log in again.";
const BAD_UPLOAD = "Something is wrong with this upload.";

/** A friendly message for any database error. */
function dbFail(where: string, err: unknown, fallback: string): { ok: false; error: string } {
  logDbError(where, err);
  return { ok: false, error: isDbDown(err) ? DB_DOWN : fallback };
}

/**
 * Adds a free classic book from Project Gutenberg:
 * check it is public domain → download the text → clean → split → save.
 */
export async function addGutenbergBook(
  gutenbergId: number,
): Promise<ActionResult<{ bookId: string; title: string; chapters: number; already: boolean }>> {
  if (!Number.isInteger(gutenbergId) || gutenbergId <= 0) return { ok: false, error: "This book number is not valid." };

  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };

    // Already in my library? Then just open it.
    const existing = await db.books.findOne({ gutenberg_id: gutenbergId }, { projection: { title: 1, chapter_count: 1 } });
    if (existing) {
      return { ok: true, bookId: existing._id as unknown as string, title: existing.title, chapters: existing.chapter_count, already: true };
    }

    const meta = await getGutenbergMeta(gutenbergId);
    if (!meta) return { ok: false, error: "We could not find this book on Project Gutenberg." };
    // Copyright rule: full text only for public-domain books.
    if (!meta.publicDomain) {
      return { ok: false, error: "This book is still under copyright, so we cannot add the full text." };
    }
    if (meta.language && meta.language !== "en") return { ok: false, error: "This book is not in English." };

    const text = cleanGutenbergText(await downloadGutenbergText(gutenbergId));
    const chapters = splitIntoChapters(text);
    if (chapters.length === 0) return { ok: false, error: "This book has no text we can read." };

    const starter = findStarter(gutenbergId);
    const bookId = await saveBookWithChapters(
      db,
      {
        title: starter?.title ?? meta.title,
        author: starter?.author ?? meta.author,
        cover_url: meta.coverUrl,
        source: "gutenberg",
        level: starter?.level ?? levelFromChapters(chapters),
        genre: starter?.genre ?? genreFromSubjects(meta.subjects),
        is_public_domain: true,
        gutenberg_id: gutenbergId,
        summary: meta.summary,
      },
      chapters,
    );
    return { ok: true, bookId, title: starter?.title ?? meta.title, chapters: chapters.length, already: false };
  } catch (err) {
    if (isDuplicate(err)) return { ok: false, error: "This book is already in your library. Please reload the page." };
    if (isDbDown(err)) return dbFail("addGutenbergBook", err, "");
    console.error(`addGutenbergBook(${gutenbergId}) failed:`, err instanceof Error ? err.message : err);
    const message = err instanceof Error ? err.message : "";
    if (/too big/i.test(message)) return { ok: false, error: "This book is too big to add." };
    if (/plain-text/i.test(message)) return { ok: false, error: "This book has no plain-text version." };
    if (/timeout|abort|fetch/i.test(message)) {
      return { ok: false, error: "Project Gutenberg is slow right now. Please try again in a minute." };
    }
    return { ok: false, error: "Sorry, we could not add this book. Please try again." };
  }
}

// ---------------------------------------------------------------------------
// Upload my own book. The browser reads the file (PDF/EPUB/DOCX/TXT) and sends only the
// text, in parts (Vercel allows 4.5 MB per request). The original file is not stored.
// 1. startUpload → a hidden book   2. addUploadChapters (many times)   3. finishUpload → visible
// ---------------------------------------------------------------------------

/** The most text one chapter may have (the parser makes ~5,000-word chapters). */
const MAX_CHAPTER_CHARS = 200_000;
const MAX_UPLOAD_CHAPTERS = 800;
/** A hidden upload older than this was stopped half-way: it is cleaned up. */
const STALE_UPLOAD_MS = 60 * 60 * 1000;

/** Checks chapters sent by the browser. Returns clean drafts or an error message. */
function cleanChapters(input: unknown): ChapterDraft[] | string {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) return BAD_UPLOAD;
  const list: ChapterDraft[] = [];
  for (const c of input as { title?: unknown; content?: unknown }[]) {
    if (typeof c?.title !== "string" || typeof c?.content !== "string") return BAD_UPLOAD;
    if (c.content.length > MAX_CHAPTER_CHARS) return "A chapter in this file is too long.";
    const content = c.content.trim();
    list.push({ title: c.title.trim().slice(0, 300) || "Part", content, wordCount: countWords(content) });
  }
  return list;
}

export async function startUpload(input: {
  title: string;
  author: string | null;
  chapterCount: number;
  /** Text from the middle of the book, to measure the level (max 20,000 characters). */
  levelSample: string;
}): Promise<ActionResult<{ bookId: string }>> {
  const title = String(input?.title ?? "").trim().slice(0, 300) || "My book";
  const author = typeof input?.author === "string" ? input.author.trim().slice(0, 200) || null : null;
  const count = Number(input?.chapterCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_UPLOAD_CHAPTERS) return { ok: false, error: BAD_UPLOAD };
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    // Clean up my uploads that stopped half-way (closed tab, lost internet).
    const stale = await db.books
      .find({ upload_pending: true, created_at: { $lt: new Date(Date.now() - STALE_UPLOAD_MS) } }, { projection: { _id: 1 } })
      .toArray();
    for (const b of stale) await deleteBookData(db, b._id as unknown as string);

    const bookId = await db.books.insertOne({
      title,
      author,
      cover_url: null,
      source: "upload",
      level: levelFromChapters([{ content: String(input.levelSample ?? "").slice(0, 20_000) }]),
      genre: null,
      is_public_domain: false,
      word_count: 0,
      chapter_count: count,
      upload_pending: true,
    });
    return { ok: true, bookId };
  } catch (err) {
    return dbFail("startUpload", err, "Sorry, we could not save this book. Please try again.");
  }
}

export async function addUploadChapters(bookId: string, firstNumber: number, chapters: unknown): Promise<ActionResult> {
  if (!isUuid(bookId) || !Number.isInteger(firstNumber) || firstNumber < 1) return { ok: false, error: BAD_UPLOAD };
  const clean = cleanChapters(chapters);
  if (typeof clean === "string") return { ok: false, error: clean };
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    const book = await db.books.findOne({ _id: bookId, upload_pending: true }, { projection: { chapter_count: 1 } });
    if (!book) return { ok: false, error: "This upload was not found. Please upload the file again." };
    if (firstNumber + clean.length - 1 > book.chapter_count) return { ok: false, error: BAD_UPLOAD };
    // Sending the same part again (a retry) replaces it.
    await db.chapters.deleteMany({ book_id: bookId, number: { $gte: firstNumber, $lt: firstNumber + clean.length } });
    await db.chapters.insertMany(chapterDocs(bookId, clean, firstNumber));
    return { ok: true };
  } catch (err) {
    return dbFail("addUploadChapters", err, "Sorry, we could not save this book. Please try again.");
  }
}

export async function finishUpload(bookId: string): Promise<ActionResult<{ bookId: string; title: string; chapters: number }>> {
  if (!isUuid(bookId)) return { ok: false, error: BAD_UPLOAD };
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    const book = await db.books.findOne({ _id: bookId, upload_pending: true }, { projection: { title: 1, chapter_count: 1 } });
    if (!book) return { ok: false, error: "This upload was not found. Please upload the file again." };
    const [stats] = await db.chapters
      .aggregate([{ $match: { book_id: bookId } }, { $group: { _id: null, n: { $sum: 1 }, words: { $sum: "$word_count" } } }])
      .toArray();
    if (!stats || stats.n !== book.chapter_count) {
      return { ok: false, error: "Some parts of the book did not arrive. Please upload it again." };
    }
    if (stats.words < 50) {
      await deleteBookData(db, bookId);
      return { ok: false, error: "We could not find enough text in this file." };
    }
    await db.books.updateOne({ _id: bookId }, { $set: { word_count: stats.words }, $unset: { upload_pending: "" } });
    await addProgressRow(db, bookId);
    return { ok: true, bookId, title: book.title, chapters: stats.n };
  } catch (err) {
    return dbFail("finishUpload", err, "Sorry, we could not save this book. Please try again.");
  }
}

/** Stops an upload half-way and removes what was saved. */
export async function cancelUpload(bookId: string): Promise<ActionResult> {
  if (!isUuid(bookId)) return { ok: false, error: BAD_UPLOAD };
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    const book = await db.books.findOne({ _id: bookId, upload_pending: true }, { projection: { _id: 1 } });
    if (book) await deleteBookData(db, bookId);
    return { ok: true };
  } catch (err) {
    return dbFail("cancelUpload", err, "Could not stop the upload.");
  }
}

// ---------------------------------------------------------------------------
// Status, remove, search
// ---------------------------------------------------------------------------

/** Moves a book to "Want to read", "Reading now" or "Finished". */
export async function setBookStatus(bookId: string, status: ReadingStatus): Promise<ActionResult> {
  if (!isUuid(bookId) || !["want", "reading", "finished"].includes(status)) {
    return { ok: false, error: "Something is wrong with this book." };
  }
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    if (!(await db.books.countDocuments({ _id: bookId }))) return { ok: false, error: "Something is wrong with this book." };
    const finished = status === "finished";
    await db.reading_progress.updateOne(
      { book_id: bookId },
      {
        $set: { status, updated_at: new Date(), ...(finished ? { percent: 100 } : {}) },
        $setOnInsert: { chapter_id: null, position: 0, minutes: 0, ...(finished ? {} : { percent: 0 }) },
      },
      { upsert: true },
    );
    return { ok: true };
  } catch (err) {
    return dbFail("setBookStatus", err, "Sorry, we could not save that. Please try again.");
  }
}

/** Deletes a book and its chapters and progress. */
export async function removeBook(bookId: string): Promise<ActionResult> {
  if (!isUuid(bookId)) return { ok: false, error: "Something is wrong with this book." };
  try {
    const db = await userDb();
    if (!db) return { ok: false, error: LOGIN_AGAIN };
    await deleteBookData(db, bookId);
    return { ok: true };
  } catch (err) {
    return dbFail("removeBook", err, "Sorry, we could not remove this book. Please try again.");
  }
}

/** Finds books whose text contains the words (full-text search on chapters). Returns book ids. */
export async function searchInsideBooks(query: string): Promise<string[]> {
  const q = query.trim().slice(0, 100);
  if (q.length < 3) return [];
  try {
    const db = await userDb();
    if (!db) return [];
    // $text understands "quoted phrases" and -minus words, like the old web search.
    const rows = await db.chapters.find({ $text: { $search: q } }, { projection: { _id: 0, book_id: 1 }, limit: 1000 }).toArray();
    const ids = [...new Set(rows.map((r) => r.book_id as string))];
    if (ids.length === 0) return [];
    const ready = await db.books.find({ _id: { $in: ids }, ...READY_BOOK }, { projection: { _id: 1 } }).toArray();
    const ok = new Set(ready.map((b) => b._id as unknown as string));
    return ids.filter((id) => ok.has(id));
  } catch (err) {
    logDbError("searchInsideBooks", err);
    return [];
  }
}
