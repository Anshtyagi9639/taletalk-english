"use server";

import { asc, ilike, or } from "drizzle-orm";
import { readyAnd } from "@/lib/books/queries";
import { logDbError } from "@/lib/db/postgres";
import { outAll } from "@/lib/db/scoped";
import { userDb } from "@/lib/session";

export type SearchResults = {
  books: { id: string; title: string; author: string | null; level: string | null }[];
  words: { id: string; word: string; meaning: string }[];
  phrases: { id: string; phrase: string; situation: string }[];
};

const EMPTY: SearchResults = { books: [], words: [], phrases: [] };

/** "50%_off" → an ILIKE pattern that matches the text literally (%, _ and \ escaped), any case. */
function contains(text: string) {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Global search: my books (title/author), saved words and saved phrases (my own documents only). */
export async function searchEverything(query: string): Promise<SearchResults> {
  const q = query.trim().slice(0, 60).replace(/\s+/g, " ");
  if (q.length < 2) return EMPTY;
  try {
    const db = await userDb();
    if (!db) return EMPTY;
    const like = contains(q);
    const b = db.books.t;
    const w = db.saved_words.t;
    const p = db.saved_phrases.t;
    const [books, words, phrases] = await Promise.all([
      db.books.find({ where: readyAnd(or(ilike(b.title, like), ilike(b.author, like))), columns: ["title", "author", "level"], orderBy: asc(b.title), limit: 6 }),
      db.saved_words.find({ where: or(ilike(w.word, like), ilike(w.meaning, like)), columns: ["word", "meaning"], orderBy: asc(w.word), limit: 6 }),
      db.saved_phrases.find({ where: or(ilike(p.phrase, like), ilike(p.situation, like)), columns: ["phrase", "situation"], limit: 6 }),
    ]);
    return {
      books: outAll<SearchResults["books"][number]>(books).map((b) => ({ ...b, author: b.author ?? null, level: b.level ?? null })),
      words: outAll(words),
      phrases: outAll(phrases),
    };
  } catch (err) {
    logDbError("searchEverything", err);
    return EMPTY;
  }
}
