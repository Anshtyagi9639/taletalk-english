"use server";

import { LEVELS, type Level } from "@/lib/books/types";
import { PLACEMENT_QUESTIONS } from "@/lib/placement/questions";
import { scorePlacement } from "@/lib/placement/score";
import { logDbError } from "@/lib/db/postgres";
import { updateProfile, type ProfilePatch } from "@/lib/profile";
import { userDb } from "@/lib/session";
import { INTERESTS } from "@/lib/topics";

type Saved = { ok: true; level: Level; right: number; total: number } | { ok: false; error: string };

async function saveProfile(patch: ProfilePatch) {
  try {
    const db = await userDb();
    if (!db) return "Please log in again.";
    await updateProfile(db, patch);
    return null;
  } catch (err) {
    logDbError("placement save", err);
    return "Could not save. Please try again.";
  }
}

function cleanInterests(ids: string[]) {
  return ids.filter((id) => INTERESTS.some((i) => i.id === id)).slice(0, 12);
}

/** Checks my quiz answers on the server and saves my level + interests. */
export async function submitPlacement(answers: (number | null)[], interests: string[]): Promise<Saved> {
  if (!Array.isArray(answers) || answers.length !== PLACEMENT_QUESTIONS.length) {
    return { ok: false, error: "Please answer the questions first." };
  }
  const result = scorePlacement(answers.map((a) => (Number.isInteger(a) ? a : null)));
  const error = await saveProfile({ level: result.level, interests: cleanInterests(interests), placement_done: true });
  if (error) return { ok: false, error };
  return { ok: true, level: result.level, right: result.right, total: result.total };
}

/** "I know my level": skip the test. */
export async function chooseLevel(level: Level, interests: string[]): Promise<Saved> {
  if (!LEVELS.includes(level)) return { ok: false, error: "Please choose a level." };
  const error = await saveProfile({ level, interests: cleanInterests(interests), placement_done: true });
  if (error) return { ok: false, error };
  return { ok: true, level, right: 0, total: 0 };
}
