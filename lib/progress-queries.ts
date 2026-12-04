import "server-only";
import { asc, desc, eq, lte } from "drizzle-orm";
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
    db.practice_log.find({ columns: ["feature", "date", "minutes"] }),
    db.reading_progress.count(eq(db.reading_progress.t.status, "finished")),
    db.saved_words.count(),
    db.mistakes.count(),
    db.saved_phrases.count(),
    db.saved_words.count(lte(db.saved_words.t.next_review_date, today)),
  ]);

  const rows = log;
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

const WORD_FIELDS = ["word", "meaning", "example", "phonetic", "hindi", "next_review_date", "interval_days", "review_count"] as const;

/** All my saved words (next review first). */
export async function getAllWords(): Promise<SavedWord[]> {
  const db = await requireUserDb();
  const t = db.saved_words.t;
  const docs = await db.saved_words.find({ columns: WORD_FIELDS, orderBy: [asc(t.next_review_date), asc(t.id)], limit: 500 });
  return outAll<SavedWord>(docs);
}

export async function getDueWords(today: string): Promise<SavedWord[]> {
  const db = await requireUserDb();
  const t = db.saved_words.t;
  const docs = await db.saved_words.find({ where: lte(t.next_review_date, today), columns: WORD_FIELDS, orderBy: [asc(t.next_review_date), asc(t.id)], limit: 30 });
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
  const docs = await db.mistakes.find({
    columns: ["wrong", "right", "reason", "type", "source_feature", "review_count", "correct_count", "created_at"],
    orderBy: desc(db.mistakes.t.created_at),
    limit: 500,
  });
  return outAll<MistakeRow>(docs);
}
