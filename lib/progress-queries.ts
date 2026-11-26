import "server-only";
import { addDays } from "@/lib/dates";
import { outAll } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";

export const FEATURE_LABELS: Record<string, string> = {
  reading: "Reading",
  talk: "Talking",
  practice: "Practice",
  speak: "Speaking",
  interview: "Interview",
  friend: "Friend chats",
};

export type DayMinutes = { date: string; byFeature: Record<string, number>; total: number };

/** Totals + the last 30 days, for the Progress page. */
export async function getProgressStats(today: string) {
  const db = await requireUserDb();
  const [log, finished, words, mistakes, phrases, dueWords] = await Promise.all([
    db.practice_log.find({}, { projection: { _id: 0, feature: 1, date: 1, minutes: 1 } }).toArray(),
    db.reading_progress.countDocuments({ status: "finished" }),
    db.saved_words.countDocuments(),
    db.mistakes.countDocuments(),
    db.saved_phrases.countDocuments(),
    db.saved_words.countDocuments({ next_review_date: { $lte: today } }),
  ]);

  const rows = log as unknown as { feature: string; date: string; minutes: number }[];
  const totals: Record<string, number> = {};
  for (const r of rows) totals[r.feature] = (totals[r.feature] ?? 0) + r.minutes;

  const days: DayMinutes[] = [];
  for (let i = 29; i >= 0; i--) {
    const date = addDays(today, -i);
    const byFeature: Record<string, number> = {};
    for (const r of rows) if (r.date === date) byFeature[r.feature] = (byFeature[r.feature] ?? 0) + r.minutes;
    days.push({ date, byFeature, total: Object.values(byFeature).reduce((s, n) => s + n, 0) });
  }

  // Heatmap: the last 18 weeks (126 days), minutes per day.
  const perDay = new Map<string, number>();
  for (const r of rows) perDay.set(r.date, (perDay.get(r.date) ?? 0) + r.minutes);
  const heat = Array.from({ length: 126 }, (_, i) => {
    const date = addDays(today, i - 125);
    return { date, total: perDay.get(date) ?? 0 };
  });

  // Longest streak ever (for the "7-day streak" and "30-day streak" badges).
  const active = [...perDay.entries()].filter(([, m]) => m > 0).map(([d]) => d).sort();
  let bestStreak = 0;
  let run = 0;
  for (let i = 0; i < active.length; i++) {
    run = i > 0 && addDays(active[i - 1], 1) === active[i] ? run + 1 : 1;
    bestStreak = Math.max(bestStreak, run);
  }

  return {
    heat,
    bestStreak,
    totals,
    totalMinutes: Object.values(totals).reduce((s, n) => s + n, 0),
    days,
    activeDays: new Set(rows.filter((r) => r.minutes > 0).map((r) => r.date)).size,
    booksFinished: finished,
    wordsSaved: words,
    wordsDue: dueWords,
    mistakes,
    phrases,
  };
}

export type SavedWord = {
  id: string;
  word: string;
  meaning: string;
  example: string | null;
  phonetic: string | null;
  hindi: string | null;
  next_review_date: string;
  interval_days: number;
  review_count: number;
};

const WORD_FIELDS = { word: 1, meaning: 1, example: 1, phonetic: 1, hindi: 1, next_review_date: 1, interval_days: 1, review_count: 1 };

/** All my saved words (next review first). */
export async function getAllWords(): Promise<SavedWord[]> {
  const db = await requireUserDb();
  const docs = await db.saved_words.find({}, { projection: WORD_FIELDS, sort: { next_review_date: 1, _id: 1 }, limit: 500 }).toArray();
  return outAll<SavedWord>(docs);
}

export async function getDueWords(today: string): Promise<SavedWord[]> {
  const db = await requireUserDb();
  const docs = await db.saved_words
    .find({ next_review_date: { $lte: today } }, { projection: WORD_FIELDS, sort: { next_review_date: 1, _id: 1 }, limit: 30 })
    .toArray();
  return outAll<SavedWord>(docs);
}

export type MistakeRow = {
  id: string;
  wrong: string;
  right: string;
  reason: string | null;
  type: string;
  source_feature: string;
  review_count: number;
  correct_count: number;
  created_at: string;
};

export async function getMistakes(): Promise<MistakeRow[]> {
  const db = await requireUserDb();
  const docs = await db.mistakes
    .find({}, { projection: { wrong: 1, right: 1, reason: 1, type: 1, source_feature: 1, review_count: 1, correct_count: 1, created_at: 1 }, sort: { created_at: -1 }, limit: 500 })
    .toArray();
  return outAll<MistakeRow>(docs);
}
