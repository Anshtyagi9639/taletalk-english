import "server-only";
import { and, asc, desc, eq, gt, gte, lt, lte, ne } from "drizzle-orm";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { readingMinutes } from "@/lib/books/levels";
import type { Level, ReadingStatus } from "@/lib/books/types";
import { addDays, dayNumber, todayIn, TZ_COOKIE, validTimeZone } from "@/lib/dates";
import type { Profile } from "@/lib/profile";
import { BOOK_PROJECTION, progressByBook, readyAnd } from "@/lib/books/queries";
import { out, outAll } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";
import { genresForInterests, INTERESTS, TALK_TOPICS } from "@/lib/topics";
import { DAY_WORDS } from "./words";

/** My "today" (in my time zone, from the tz cookie). */
export async function getToday() {
  await connection(); // we read the clock: only at request time
  const tz = validTimeZone((await cookies()).get(TZ_COOKIE)?.value);
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(now));
  const label = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(now);
  return { tz, date: todayIn(tz, now), hour, label };
}

// ---------------------------------------------------------------------------
// Streak + today's minutes
// ---------------------------------------------------------------------------

export async function getStreakAndMinutes(date: string) {
  const db = await requireUserDb();
  const pl = db.practice_log.t;
  const rows = await db.practice_log.find({ where: and(gte(pl.date, addDays(date, -400)), lte(pl.date, date)), columns: ["feature", "date", "minutes"] });
  const activeDays = new Set(rows.filter((r) => r.minutes > 0).map((r) => r.date));

  // Count back from today (or from yesterday, if I have not practised yet today).
  let day = activeDays.has(date) ? date : addDays(date, -1);
  let streak = 0;
  while (activeDays.has(day)) {
    streak++;
    day = addDays(day, -1);
  }

  const today = rows.filter((r) => r.date === date);
  const minutes = (feature: string) => today.filter((r) => r.feature === feature).reduce((s, r) => s + r.minutes, 0);
  // The last 7 days, oldest first (for the small streak calendar).
  const week = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(date, i - 6);
    return { date: d, active: activeDays.has(d) };
  });
  return { streak, week, readingToday: minutes("reading"), talkingToday: minutes("talk") };
}

/** Daily goal split: ~60% reading, ~40% talking (25 min → 15 + 10). */
export function splitGoal(total: number) {
  const reading = Math.round(total * 0.6);
  return { reading, talking: Math.max(0, total - reading) };
}

// ---------------------------------------------------------------------------
// Today's story (daily_plan)
// ---------------------------------------------------------------------------

const LEVEL_ORDER: Level[] = ["A1", "A2", "B1", "B2", "C1", "C2"];

type Candidate = {
  id: string;
  title: string;
  author: string | null;
  cover_url: string | null;
  level: Level | null;
  genre: string | null;
  source: string;
  word_count: number;
  chapter_count: number;
  status: ReadingStatus;
};

export type PlanBook = Pick<Candidate, "id" | "title" | "author" | "cover_url" | "level" | "word_count">;
export type DailyPlan = { story: PlanBook | null; backup: PlanBook | null; reason: string | null; completed: boolean };

/** Small stable random number per date + book (so ties are broken the same way all day). */
function jitter(date: string, id: string) {
  let h = dayNumber(date);
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return (Math.abs(h) % 1000) / 10000;
}

function score(b: Candidate, profile: Profile, liked: Set<string>, recent: Set<string>, date: string) {
  const status = b.status;
  const reasons: { weight: number; text: string }[] = [];
  let s = 0;

  const mine = LEVEL_ORDER.indexOf(profile.level);
  const diff = b.level ? LEVEL_ORDER.indexOf(b.level) - mine : 1;
  if (diff === 0) {
    s += 3;
    reasons.push({ weight: 3, text: `It is at your level (${profile.level}).` });
  } else if (diff === 1) {
    s += 2;
    reasons.push({ weight: 2, text: `A small step up from your level (${profile.level} → ${b.level}).` });
  } else if (diff === -1) {
    s += 1.5;
    reasons.push({ weight: 1, text: "Easy reading for a relaxed day." });
  } else s -= Math.abs(diff);

  if (b.genre && liked.has(b.genre)) {
    s += 2;
    const interest = INTERESTS.find((i) => i.genres.includes(b.genre!) && profile.interests.includes(i.id));
    reasons.push({ weight: 2.5, text: `You like ${(interest?.label ?? b.genre).toLowerCase()}.` });
  }
  const minutes = readingMinutes(b.word_count);
  if (minutes <= 60) {
    s += 1;
    reasons.push({ weight: 1.5, text: `A short read: about ${minutes} min.` });
  }
  if (b.source === "ai" && status === "want") {
    s += 1;
    reasons.push({ weight: 2, text: "Written just for you." });
  }
  if (status === "reading") s += 0.5;
  if (recent.has(b.id)) s -= 3;

  const reason = reasons
    .sort((a, b2) => b2.weight - a.weight)
    .slice(0, 2)
    .map((r) => r.text)
    .join(" ");
  return { s: s + jitter(date, b.id), reason: reason || "A good story to practise your reading." };
}

/** Today's plan: made once per day, then read from the database. */
export async function getDailyPlan(date: string, profile: Profile): Promise<DailyPlan> {
  const db = await requireUserDb();
  const planBook = async (id: string | null) => {
    if (!id) return null;
    const b = await db.books.findOne({ where: readyAnd(eq(db.books.t.id, id)), columns: ["title", "author", "cover_url", "level", "word_count"] });
    return b ? out<PlanBook>(b) : null;
  };

  const dp = db.daily_plan.t;
  const existing = await db.daily_plan.findOne({ where: eq(dp.date, date) });
  if (existing) {
    const [story, backup] = await Promise.all([planBook(existing.story_book_id ?? null), planBook(existing.backup_book_id ?? null)]);
    return { story, backup, reason: existing.reason ?? null, completed: Boolean(existing.completed) };
  }

  // Make today's plan.
  const [books, recentPlans] = await Promise.all([
    candidates(),
    db.daily_plan.find({ where: and(gte(dp.date, addDays(date, -7)), lt(dp.date, date)), columns: ["story_book_id"] }),
  ]);
  const recent = new Set(recentPlans.map((p) => p.story_book_id as string));
  const liked = genresForInterests(profile.interests);
  const ranked = books
    .filter((b) => b.status !== "finished")
    .map((b) => ({ b, ...score(b, profile, liked, recent, date) }))
    .sort((x, y) => y.s - x.s);

  const story = ranked[0];
  const backup = ranked[1];
  // Only the first request of the day writes the plan (unique user + date; a second one changes nothing).
  await db.daily_plan
    .upsert(
      { date, story_book_id: story?.b.id ?? null, backup_book_id: backup?.b.id ?? null, reason: story?.reason ?? null, completed: false },
      { target: [dp.user_id, dp.date] },
    )
    .catch(() => {}); // a deleted book at the same moment etc.: today's plan is just not saved, fine
  const pick = (c?: { b: Candidate }) =>
    c ? { id: c.b.id, title: c.b.title, author: c.b.author, cover_url: c.b.cover_url, level: c.b.level, word_count: c.b.word_count } : null;
  return { story: pick(story), backup: pick(backup), reason: story?.reason ?? null, completed: false };
}

/** My readable books (not "info only", with chapters) and their reading status. */
async function candidates(limit = 300): Promise<Candidate[]> {
  const db = await requireUserDb();
  const bt = db.books.t;
  const docs = await db.books.find({
    where: readyAnd(and(ne(bt.source, "info_only"), gt(bt.chapter_count, 0))),
    columns: BOOK_PROJECTION,
    orderBy: desc(bt.created_at),
    limit,
  });
  const progress = await progressByBook(docs.map((d) => d.id));
  return docs.map((d) => {
    const b = out<Omit<Candidate, "status">>(d);
    return { ...b, status: progress.get(b.id)?.status ?? "want" };
  });
}

export type MoodPicks = { relax: PlanBook | null; challenge: PlanBook | null };

/**
 * Mood picker on Today: "Relax" = an easy, short story; "Challenge" = a step above my level.
 * ("Learn" is today's planned story.) Only unfinished books from my library.
 */
export async function getMoodPicks(profile: Profile, exclude: string | null): Promise<MoodPicks> {
  const mine = LEVEL_ORDER.indexOf(profile.level);
  const books = (await candidates()).filter((b) => b.id !== exclude && b.status !== "finished");
  const diff = (b: Candidate) => (b.level ? LEVEL_ORDER.indexOf(b.level) - mine : 0);
  const relax = books.filter((b) => diff(b) <= 0).sort((a, b) => diff(a) - diff(b) || a.word_count - b.word_count)[0];
  const challenge = books.filter((b) => diff(b) >= 1).sort((a, b) => diff(a) - diff(b) || a.word_count - b.word_count)[0];
  const pick = (b?: Candidate) =>
    b ? { id: b.id, title: b.title, author: b.author, cover_url: b.cover_url, level: b.level, word_count: b.word_count } : null;
  return { relax: pick(relax), challenge: pick(challenge) };
}

// ---------------------------------------------------------------------------
// Word of the day, talk topic, mistakes
// ---------------------------------------------------------------------------

export type WordOfDay = { word: string; meaning: string; example: string | null; mine: boolean };

/** One of MY saved words that is due for review, or a useful word for my level. */
export async function getWordOfDay(date: string, level: Level): Promise<WordOfDay> {
  const db = await requireUserDb();
  const sw = db.saved_words.t;
  const data = await db.saved_words.findOne({
    where: lte(sw.next_review_date, date),
    columns: ["word", "meaning", "example"],
    orderBy: [asc(sw.next_review_date), asc(sw.id)],
  });
  if (data) return { word: data.word, meaning: data.meaning, example: data.example ?? null, mine: true };

  const forLevel = DAY_WORDS.filter((w) => w.level === (level === "A1" ? "A2" : level === "C2" ? "C1" : level));
  const w = forLevel[dayNumber(date) % forLevel.length];
  return { word: w.word, meaning: w.meaning, example: w.example, mine: false };
}

export function talkTopicFor(date: string) {
  return TALK_TOPICS[dayNumber(date) % TALK_TOPICS.length];
}

export type ReviewMistake = { id: string; wrong: string; right: string; reason: string | null; type: string };

/** Up to 5 mistakes to practise: yesterday's first, then the ones I got wrong most recently. */
export async function getMistakesToReview(date: string): Promise<ReviewMistake[]> {
  const db = await requireUserDb();
  const columns = ["wrong", "right", "reason", "type"] as const;
  const mt = db.mistakes.t;
  const yesterday = await db.mistakes.find({
    where: and(gte(mt.created_at, new Date(`${addDays(date, -1)}T00:00:00Z`)), lt(mt.created_at, new Date(`${date}T00:00:00Z`))),
    columns,
    orderBy: desc(mt.created_at),
    limit: 5,
  });
  const list = outAll<ReviewMistake>(yesterday);
  if (list.length >= 5) return list;

  const more = await db.mistakes.find({ columns, orderBy: [asc(mt.correct_count), desc(mt.created_at)], limit: 10 });
  for (const m of outAll<ReviewMistake>(more)) {
    if (list.length >= 5) break;
    if (!list.some((x) => x.id === m.id)) list.push(m);
  }
  return list;
}
