"use server";

import { aiAction, chat } from "@/lib/ai";
import { isUuid } from "@/lib/books/queries";
import { eq, lt } from "drizzle-orm";
import { isDuplicate, logDbError } from "@/lib/db/postgres";
import { out } from "@/lib/db/scoped";
import { WATCH_QUIZ, WATCH_SUMMARY } from "@/lib/prompts";
import { cleanQuestions, QUESTION_SCHEMA, type QuizQuestion } from "@/lib/quiz";
import { actionDb } from "@/lib/session";
import type { WatchSource, WatchSummary } from "@/lib/watch/queries";
import {
  downloadCaptionTrack,
  fetchVideoInfo,
  listCaptionTracks,
  OwnerCaptionError,
  ownerImportConfigured,
  type CaptionTrack,
  type VideoInfo,
} from "@/lib/watch/server";
import { parseTranscript, transcriptForAi, TranscriptError, type Cue } from "@/lib/watch/transcript";
import { isVideoId } from "@/lib/watch/youtube";

type Fail = { ok: false; error: string };
const SAVE_FAILED = "Could not save. Please try again in a minute.";
const NOT_FOUND = "This video was not found in your history.";

// ---------------------------------------------------------------------------
// Video info
// ---------------------------------------------------------------------------

/** Title / embeddable / captions (only with YOUTUBE_API_KEY) + is "import my own captions" set up. */
export async function getVideoInfo(videoId: string): Promise<{ ok: true; info: VideoInfo; ownerImport: boolean; savedId: string | null } | Fail> {
  if (!isVideoId(videoId)) return { ok: false, error: "This video link is not valid." };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, error: db };
  const [info, saved] = await Promise.all([
    fetchVideoInfo(videoId),
    db.watch_items.findOne({ where: eq(db.watch_items.t.video_id, videoId), columns: ["id"] }).catch(() => null),
  ]);
  return { ok: true, info, ownerImport: ownerImportConfigured(), savedId: saved?.id ?? null };
}

// ---------------------------------------------------------------------------
// Save, rename, delete
// ---------------------------------------------------------------------------

/**
 * Saves a video + its transcript to my Reading History (one per video: saving again replaces it).
 * The server reads the transcript again (never trusts the browser's version).
 */
export async function saveWatchItem(input: {
  videoId: string;
  title: string;
  raw: string;
  fileName: string;
  source: WatchSource;
  language?: string;
}): Promise<{ ok: true; id: string } | Fail> {
  if (!isVideoId(input?.videoId)) return { ok: false, error: "This video link is not valid." };
  const source: WatchSource = input.source === "file" || input.source === "owner" ? input.source : "paste";
  let parsed;
  try {
    parsed = parseTranscript(input.raw, String(input.fileName ?? "").slice(0, 200));
  } catch (err) {
    return { ok: false, error: err instanceof TranscriptError ? err.message : "This transcript could not be read." };
  }
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, error: db };
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || `YouTube video ${input.videoId}`;
  const language = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(input.language ?? "") ? input.language! : "en";
  const now = new Date();
  try {
    const t = db.watch_items.t;
    const fields = {
      title,
      source,
      format: parsed.format,
      language,
      cues: parsed.cues,
      timed: parsed.timed,
      chars: parsed.chars,
      summary: null, // a new transcript → old summary / quiz are not valid any more
      quiz: null,
      updated_at: now,
    };
    // One saved transcript per video: insert, or replace the one I saved before (unique user + video).
    await db.watch_items.upsert({ video_id: input.videoId, ...fields }, { target: [t.user_id, t.video_id], set: fields });
    const doc = await db.watch_items.findOne({ where: eq(t.video_id, input.videoId), columns: ["id"] });
    if (!doc) return { ok: false, error: SAVE_FAILED };
    return { ok: true, id: doc.id };
  } catch (err) {
    if (isDuplicate(err)) return { ok: false, error: "Saved in another tab at the same time. Please reload." };
    logDbError("saveWatchItem", err);
    return { ok: false, error: SAVE_FAILED };
  }
}

export async function renameWatchItem(id: string, title: string): Promise<{ ok: true; title: string } | Fail> {
  const t = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!isUuid(id)) return { ok: false, error: NOT_FOUND };
  if (!t) return { ok: false, error: "Please type a name." };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, error: db };
  try {
    const matched = await db.watch_items.update(eq(db.watch_items.t.id, id), { title: t, updated_at: new Date() });
    return matched ? { ok: true, title: t } : { ok: false, error: NOT_FOUND };
  } catch (err) {
    logDbError("renameWatchItem", err);
    return { ok: false, error: SAVE_FAILED };
  }
}

/** Deletes a saved video: its transcript, summary and quiz (all stored in the one document). */
export async function deleteWatchItem(id: string): Promise<{ ok: boolean }> {
  if (!isUuid(id)) return { ok: false };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false };
  try {
    const deleted = await db.watch_items.delete(eq(db.watch_items.t.id, id));
    return { ok: deleted === 1 };
  } catch (err) {
    logDbError("deleteWatchItem", err);
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// AI: summary + quiz (made from the SAVED transcript only, cached)
// ---------------------------------------------------------------------------

async function loadCues(id: string) {
  if (!isUuid(id)) return { error: NOT_FOUND } as const;
  const db = await actionDb();
  if (typeof db === "string") return { error: db } as const;
  const doc = await db.watch_items.findOne({ where: eq(db.watch_items.t.id, id), columns: ["cues", "title", "summary", "quiz"] }).catch(() => null);
  if (!doc) return { error: NOT_FOUND } as const;
  const w = out<{ id: string; cues: Cue[]; title: string; summary: WatchSummary | null; quiz: QuizQuestion[] | null }>(doc);
  return { db, w } as const;
}

const SUMMARY_SCHEMA = {
  name: "watch_summary",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "key_points", "note"],
    properties: { summary: { type: "string" }, key_points: { type: "array", items: { type: "string" } }, note: { type: "string" } },
  },
};

export async function summarizeWatch(id: string, refresh = false): Promise<{ ok: true; summary: WatchSummary } | Fail> {
  const loaded = await loadCues(id);
  if ("error" in loaded) return { ok: false, error: loaded.error ?? NOT_FOUND };
  const { db, w } = loaded;
  if (w.summary && !refresh) return { ok: true, summary: w.summary };
  const ai = transcriptForAi(w.cues);
  const res = await aiAction(() =>
    chat<Omit<WatchSummary, "cut">>({
      feature: "watch.summary",
      task: WATCH_SUMMARY,
      input: `Transcript${ai.cut ? " (only the first part — the video is longer)" : ""}:\n\n${ai.text}`,
      schema: SUMMARY_SCHEMA,
      maxTokens: 1200,
    }),
  );
  if (!res.ok) return res;
  const summary: WatchSummary = {
    summary: res.data.summary.trim(),
    key_points: res.data.key_points.map((p) => p.trim()).filter(Boolean).slice(0, 5),
    note: res.data.note.trim(),
    cut: ai.cut,
  };
  await db.watch_items.update(eq(db.watch_items.t.id, w.id), { summary }).catch((err) => logDbError("save watch summary", err));
  return { ok: true, summary };
}

const QUIZ_SCHEMA = {
  name: "watch_quiz",
  schema: { type: "object", additionalProperties: false, required: ["questions"], properties: { questions: { type: "array", items: QUESTION_SCHEMA } } },
};

export async function quizWatch(id: string, refresh = false): Promise<{ ok: true; questions: QuizQuestion[] } | Fail> {
  const loaded = await loadCues(id);
  if ("error" in loaded) return { ok: false, error: loaded.error ?? NOT_FOUND };
  const { db, w } = loaded;
  if (w.quiz?.length && !refresh) return { ok: true, questions: w.quiz };
  const ai = transcriptForAi(w.cues);
  const res = await aiAction(() =>
    chat<{ questions: QuizQuestion[] }>({ feature: "watch.quiz", task: WATCH_QUIZ, input: `Transcript:\n\n${ai.text}`, schema: QUIZ_SCHEMA, maxTokens: 2500 }),
  );
  if (!res.ok) return res;
  const questions = cleanQuestions(res.data.questions).slice(0, 5);
  if (questions.length === 0) return { ok: false, error: "No questions came back. Please try again." };
  await db.watch_items.update(eq(db.watch_items.t.id, w.id), { quiz: questions }).catch((err) => logDbError("save watch quiz", err));
  return { ok: true, questions };
}

// ---------------------------------------------------------------------------
// Import MY OWN captions (Google sign-in, optional)
// ---------------------------------------------------------------------------

async function youtubeToken() {
  const db = await actionDb();
  if (typeof db === "string") return { error: db } as const;
  // An expired token is never used (and is deleted: this replaces MongoDB's TTL index).
  const yt = db.youtube_tokens.t;
  await db.youtube_tokens.delete(lt(yt.expires_at, new Date())).catch(() => {});
  const t = await db.youtube_tokens.findOne({ columns: ["access_token", "expires_at"] }).catch(() => null);
  if (!t || !(t.expires_at instanceof Date) || t.expires_at.getTime() < Date.now() + 30_000) return { error: "connect" } as const;
  return { token: t.access_token } as const;
}

export async function listOwnerCaptions(videoId: string): Promise<{ ok: true; tracks: CaptionTrack[] } | { ok: false; error: string; connect?: boolean }> {
  if (!isVideoId(videoId)) return { ok: false, error: "This video link is not valid." };
  if (!ownerImportConfigured()) return { ok: false, error: "Importing your own captions is not set up in this app." };
  const t = await youtubeToken();
  if ("error" in t) return t.error === "connect" ? { ok: false, error: "Please connect your YouTube account first.", connect: true } : { ok: false, error: t.error ?? "" };
  try {
    const tracks = await listCaptionTracks(videoId, t.token);
    if (tracks.length === 0) return { ok: false, error: "This video has no caption tracks you can download." };
    return { ok: true, tracks };
  } catch (err) {
    return { ok: false, error: err instanceof OwnerCaptionError ? err.message : "YouTube is not answering right now. Please try again later." };
  }
}

export async function importOwnerCaption(trackId: string): Promise<{ ok: true; raw: string } | Fail> {
  if (!/^[A-Za-z0-9_.:-]{5,200}$/.test(String(trackId ?? ""))) return { ok: false, error: "This caption track is not valid." };
  const t = await youtubeToken();
  if ("error" in t) return { ok: false, error: t.error === "connect" ? "Please connect your YouTube account first." : (t.error ?? "") };
  try {
    return { ok: true, raw: await downloadCaptionTrack(trackId, t.token) };
  } catch (err) {
    return { ok: false, error: err instanceof OwnerCaptionError ? err.message : "YouTube is not answering right now. Please try again later." };
  }
}

/** Forget my YouTube sign-in now (it also expires by itself within 1 hour). */
export async function disconnectYouTube(): Promise<{ ok: boolean }> {
  const db = await actionDb();
  if (typeof db === "string") return { ok: false };
  await db.youtube_tokens.delete().catch(() => {});
  return { ok: true };
}
