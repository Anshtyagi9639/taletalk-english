"use server";

import { addMinutes } from "@/lib/db/minutes";
import { logDbError } from "@/lib/db/postgres";
import { userDb } from "@/lib/session";

/** Features that count practice minutes (Reading saves its minutes with the reading progress). */
const FEATURES = ["talk", "practice", "speak", "interview", "friend"] as const;
export type MinuteFeature = (typeof FEATURES)[number];

/** One more active minute today for a feature (streak + Progress stats). */
export async function logMinute(feature: MinuteFeature, localDate: string) {
  if (!FEATURES.includes(feature) || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return;
  try {
    const db = await userDb();
    if (db) await addMinutes(db, feature, localDate, 1);
  } catch (err) {
    logDbError("logMinute", err); // a lost minute is not worth an error message
  }
}
