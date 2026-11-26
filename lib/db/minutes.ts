import "server-only";
import type { UserDb } from "./scoped";

/** Adds practice minutes for a feature on my local date (was the SQL function add_practice_minutes). */
export async function addMinutes(db: UserDb, feature: string, date: string, minutes: number) {
  const m = Math.max(0, Math.floor(minutes));
  try {
    await db.practice_log.updateOne({ feature, date }, { $inc: { minutes: m } }, { upsert: true });
  } catch (err) {
    // Two requests created the same day at the same moment: the second one just adds.
    if ((err as { code?: number })?.code !== 11000) throw err;
    await db.practice_log.updateOne({ feature, date }, { $inc: { minutes: m } });
  }
}
