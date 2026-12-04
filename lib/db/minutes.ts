import "server-only";
import { sql } from "drizzle-orm";
import type { UserDb } from "./scoped";

/** Adds practice minutes for a feature on my local date (one atomic upsert; parallel requests just add up). */
export async function addMinutes(db: UserDb, feature: string, date: string, minutes: number) {
  const m = Math.max(0, Math.floor(minutes));
  const t = db.practice_log.t;
  await db.practice_log.upsert(
    { feature, date, minutes: m },
    { target: [t.user_id, t.feature, t.date], set: { minutes: sql`${t.minutes} + ${m}` } },
  );
}
