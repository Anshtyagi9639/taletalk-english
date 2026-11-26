"use server";

import { isUuid } from "@/lib/books/queries";
import { logDbError } from "@/lib/db/mongo";
import { userDb } from "@/lib/session";

/** "I read it": marks today's story as done. */
export async function markPlanDone(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false as const };
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    await db.daily_plan.updateOne({ date }, { $set: { completed: true } });
    return { ok: true as const };
  } catch (err) {
    logDbError("markPlanDone", err);
    return { ok: false as const };
  }
}

/** Practising a mistake: count the try (and whether I chose the right sentence). */
export async function reviewMistake(id: string, correct: boolean) {
  if (!isUuid(id)) return { ok: false as const };
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    const res = await db.mistakes.updateOne(
      { _id: id },
      { $inc: { review_count: 1, correct_count: correct ? 1 : 0 }, $set: { last_reviewed_at: new Date() } },
    );
    return { ok: res.matchedCount === 1 };
  } catch (err) {
    logDbError("reviewMistake", err);
    return { ok: false as const };
  }
}
