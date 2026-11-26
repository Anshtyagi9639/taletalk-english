"use server";

import { READY_BOOK } from "@/lib/books/queries";
import { logDbError } from "@/lib/db/mongo";
import { outAll } from "@/lib/db/scoped";
import { userDb } from "@/lib/session";

export type SearchResults = {
  books: { id: string; title: string; author: string | null; level: string | null }[];
  words: { id: string; word: string; meaning: string }[];
  phrases: { id: string; phrase: string; situation: string }[];
};

const EMPTY: SearchResults = { books: [], words: [], phrases: [] };

/** "a.b" → a regex that matches the text literally (no special characters), any case. */
function contains(text: string) {
  return { $regex: text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
}

/** Global search: my books (title/author), saved words and saved phrases (my own documents only). */
export async function searchEverything(query: string): Promise<SearchResults> {
  const q = query.trim().slice(0, 60).replace(/\s+/g, " ");
  if (q.length < 2) return EMPTY;
  try {
    const db = await userDb();
    if (!db) return EMPTY;
    const like = contains(q);
    const [books, words, phrases] = await Promise.all([
      db.books
        .find({ ...READY_BOOK, $or: [{ title: like }, { author: like }] }, { projection: { title: 1, author: 1, level: 1 }, sort: { title: 1 }, limit: 6 })
        .toArray(),
      db.saved_words.find({ $or: [{ word: like }, { meaning: like }] }, { projection: { word: 1, meaning: 1 }, sort: { word: 1 }, limit: 6 }).toArray(),
      db.saved_phrases.find({ $or: [{ phrase: like }, { situation: like }] }, { projection: { phrase: 1, situation: 1 }, limit: 6 }).toArray(),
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
