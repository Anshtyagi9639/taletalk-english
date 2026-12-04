import "server-only";
import { logDbError } from "@/lib/db/postgres";
import type { UserDb } from "@/lib/db/scoped";
import { userDb } from "@/lib/session";

export const MISTAKE_TYPES = [
  "tense", "article", "preposition", "word choice", "spelling", "punctuation", "word order", "other",
] as const;
export type MistakeType = (typeof MISTAKE_TYPES)[number];

export type NewMistake = { wrong: string; right: string; reason: string; type: string };

/** Saves mistakes to my notebook (skips empty ones and "wrong = right"). Never throws. */
export async function saveMistakes(list: NewMistake[], sourceFeature: string, db?: UserDb | null) {
  const rows = list
    .filter((m) => m.wrong?.trim() && m.right?.trim() && m.wrong.trim() !== m.right.trim())
    .slice(0, 20)
    .map((m) => ({
      wrong: m.wrong.trim().slice(0, 500),
      right: m.right.trim().slice(0, 500),
      reason: m.reason?.trim().slice(0, 300) || null,
      type: (MISTAKE_TYPES as readonly string[]).includes(m.type) ? m.type : "other",
      source_feature: sourceFeature,
      review_count: 0,
      correct_count: 0,
      last_reviewed_at: null,
    }));
  if (rows.length === 0) return 0;
  try {
    const mine = db ?? (await userDb());
    if (!mine) return 0;
    await mine.mistakes.insertMany(rows);
    return rows.length;
  } catch (err) {
    logDbError("saveMistakes", err);
    return 0;
  }
}
