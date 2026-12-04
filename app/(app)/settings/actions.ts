"use server";

import { LEVELS, type Level } from "@/lib/books/types";
import { logDbError } from "@/lib/db/postgres";
import { updateProfile } from "@/lib/profile";
import { userDb } from "@/lib/session";
import { INTERESTS } from "@/lib/topics";
import { isValidVoice, SPEEDS } from "@/lib/voices";

export type SettingsInput = {
  level: Level;
  interests: string[];
  dailyGoalMinutes: number;
  hindiHelp: boolean;
  voice: string;
  speed: number;
};

export async function saveSettings(input: SettingsInput) {
  if (!LEVELS.includes(input.level)) return { ok: false as const, error: "Please choose a level." };
  if (!Number.isInteger(input.dailyGoalMinutes) || input.dailyGoalMinutes < 5 || input.dailyGoalMinutes > 240) {
    return { ok: false as const, error: "Please choose a daily goal." };
  }
  if (!isValidVoice(input.voice) || !SPEEDS.some((s) => s === input.speed)) return { ok: false as const, error: "Please choose a voice." };

  try {
    const db = await userDb();
    if (!db) return { ok: false as const, error: "Please log in again." };
    await updateProfile(db, {
      level: input.level,
      interests: input.interests.filter((i) => INTERESTS.some((x) => x.id === i)).slice(0, 12),
      daily_goal_minutes: input.dailyGoalMinutes,
      hindi_help: input.hindiHelp,
      voice: input.voice,
      tts_speed: input.speed,
    });
    return { ok: true as const };
  } catch (err) {
    logDbError("saveSettings", err);
    return { ok: false as const, error: "Could not save. Please try again." };
  }
}
