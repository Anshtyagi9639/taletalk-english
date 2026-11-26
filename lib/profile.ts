import "server-only";
import { LEVELS, type Level } from "@/lib/books/types";
import type { InterviewProfile } from "@/lib/interview";
import type { UserDb } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";

export type Profile = {
  level: Level;
  interests: string[];
  dailyGoalMinutes: number;
  hindiHelp: boolean;
  placementDone: boolean;
  interview: InterviewProfile;
};

/** My learning profile (safe defaults if the row is missing). */
export async function getProfile(): Promise<Profile> {
  const db = await requireUserDb();
  const data = await db.profiles.findOne({});
  return {
    level: LEVELS.includes(data?.level) ? (data!.level as Level) : "A2",
    interests: Array.isArray(data?.interests) ? data!.interests : [],
    dailyGoalMinutes: Number(data?.daily_goal_minutes) || 25,
    hindiHelp: Boolean(data?.hindi_help),
    placementDone: Boolean(data?.placement_done),
    interview: {
      role: data?.interview_role ?? "",
      topics: Array.isArray(data?.interview_topics) ? data!.interview_topics : [],
      experience: data?.experience_level ?? "",
    },
  };
}

/** Saves some profile fields (creates my profile the first time). */
export async function updateProfile(db: UserDb, patch: Record<string, unknown>) {
  await db.profiles.updateOne({}, { $set: { ...patch, updated_at: new Date() } }, { upsert: true });
}
