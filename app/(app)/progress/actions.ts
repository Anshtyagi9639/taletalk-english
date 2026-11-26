"use server";

import { isUuid } from "@/lib/books/queries";
import { addDays } from "@/lib/dates";
import { nextInterval } from "@/lib/srs";
import { logDbError } from "@/lib/db/mongo";
import { userDb } from "@/lib/session";

/** A flashcard answer: schedule the next review. `localDate` = today on my device. */
export async function reviewWord(id: string, knew: boolean, localDate: string) {
  if (!isUuid(id) || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return { ok: false as const };
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    const data = await db.saved_words.findOne({ _id: id }, { projection: { interval_days: 1 } });
    if (!data) return { ok: false as const };
    const interval = nextInterval(data.interval_days, knew);
    await db.saved_words.updateOne(
      { _id: id },
      { $set: { interval_days: interval, next_review_date: addDays(localDate, interval) }, $inc: { review_count: 1 } },
    );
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
    const res = await db[collection].deleteOne({ _id: id });
    return { ok: res.deletedCount === 1 };
  } catch (err) {
    logDbError(`delete ${collection}`, err);
    return { ok: false as const };
  }
}
