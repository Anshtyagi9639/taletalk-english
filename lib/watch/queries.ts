import "server-only";
import { isUuid } from "@/lib/books/queries";
import { out, outAll } from "@/lib/db/scoped";
import type { QuizQuestion } from "@/lib/quiz";
import { requireUserDb } from "@/lib/session";
import type { Cue, TranscriptFormat } from "./transcript";

export type WatchSource = "paste" | "file" | "owner";
export type WatchSummary = { summary: string; key_points: string[]; note: string; cut: boolean };

export type WatchItem = {
  id: string;
  video_id: string;
  title: string;
  source: WatchSource;
  format: TranscriptFormat;
  language: string;
  cues: Cue[];
  timed: boolean;
  summary: WatchSummary | null;
  quiz: QuizQuestion[] | null;
  created_at: string;
  updated_at: string;
};

/** One of MY saved videos with its transcript (null if not mine or not found). */
export async function getWatchItem(id: string): Promise<WatchItem | null> {
  if (!isUuid(id)) return null;
  const db = await requireUserDb();
  const doc = await db.watch_items.findOne({ _id: id });
  if (!doc) return null;
  const w = out<WatchItem>(doc);
  return { ...w, summary: w.summary ?? null, quiz: w.quiz ?? null };
}

export type WatchListItem = { id: string; video_id: string; title: string; updated_at: string; lines: number };

/** My Watch & Read history, newest first (no transcript text). */
export async function getWatchHistory(limit = 50): Promise<WatchListItem[]> {
  const db = await requireUserDb();
  const docs = await db.watch_items
    .aggregate([
      { $sort: { updated_at: -1 } },
      { $limit: limit },
      { $project: { video_id: 1, title: 1, updated_at: 1, lines: { $size: "$cues" } } },
    ])
    .toArray();
  return outAll<WatchListItem>(docs);
}
