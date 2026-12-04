"use server";

import { eq, sql } from "drizzle-orm";
import { isUuid } from "@/lib/books/queries";
import { addDays } from "@/lib/dates";
import { nextInterval } from "@/lib/srs";
import { logDbError } from "@/lib/db/postgres";
import { userDb } from "@/lib/session";

/** A flashcard answer: schedule the next review. `localDate` = today on my device. */
export async function reviewWord(id: string, knew: boolean, localDate: string) {
  if (!isUuid(id) || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return { ok: false as const };
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    const t = db.saved_words.t;
    const data = await db.saved_words.findOne({ where: eq(t.id, id), columns: ["interval_days"] });
    if (!data) return { ok: false as const };
    const interval = nextInterval(data.interval_days, knew);
    await db.saved_words.update(eq(t.id, id), {
      interval_days: interval,
      next_review_date: addDays(localDate, interval),
      review_count: sql`${t.review_count} + 1`,
    });
    return { ok: true as const, interval };
  } catch (err) {
    logDbError("reviewWord", err);
    return { ok: false as const };
  }
}

export async function deleteWord(id: string) {
  if (!isUuid(id)) return { ok: false as const };
  return deleteMine("saved_words", id);
}

export async function deleteMistake(id: string) {
  if (!isUuid(id)) return { ok: false as const };
  return deleteMine("mistakes", id);
}

async function deleteMine(collection: "saved_words" | "mistakes", id: string) {
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    const deleted = collection === "saved_words" ? await db.saved_words.delete(eq(db.saved_words.t.id, id)) : await db.mistakes.delete(eq(db.mistakes.t.id, id));
    return { ok: deleted === 1 };
  } catch (err) {
    logDbError(`delete ${collection}`, err);
    return { ok: false as const };
  }
}
