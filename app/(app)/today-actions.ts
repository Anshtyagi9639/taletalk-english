"use server";

import { eq, sql } from "drizzle-orm";
import { isUuid } from "@/lib/books/queries";
import { logDbError } from "@/lib/db/postgres";
import { userDb } from "@/lib/session";

/** "I read it": marks today's story as done. */
export async function markPlanDone(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false as const };
  try {
    const db = await userDb();
    if (!db) return { ok: false as const };
    await db.daily_plan.update(eq(db.daily_plan.t.date, date), { completed: true });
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
    const t = db.mistakes.t;
    const matched = await db.mistakes.update(eq(t.id, id), {
      review_count: sql`${t.review_count} + 1`,
      correct_count: sql`${t.correct_count} + ${correct ? 1 : 0}`,
      last_reviewed_at: new Date(),
    });
    return { ok: matched === 1 };
  } catch (err) {
    logDbError("reviewMistake", err);
    return { ok: false as const };
  }
}
