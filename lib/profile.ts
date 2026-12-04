import "server-only";
import { LEVELS, type Level } from "@/lib/books/types";
import type { InterviewProfile } from "@/lib/interview";
import type { SetValues, UserDb } from "@/lib/db/scoped";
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
  const data = await db.profiles.findOne();
  return {
    level: LEVELS.includes(data?.level as Level) ? (data!.level as Level) : "A2",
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

/** Profile fields that can be saved (unknown names are a type error, not a silent new field). */
export type ProfilePatch = Omit<SetValues<"profiles">, "created_at" | "updated_at">;

/** Saves some profile fields (creates my profile the first time: one row per user). */
export async function updateProfile(db: UserDb, patch: ProfilePatch) {
  const t = db.profiles.t;
  const set = { ...patch, updated_at: new Date() };
  await db.profiles.upsert(set as never, { target: [t.user_id], set });
}
