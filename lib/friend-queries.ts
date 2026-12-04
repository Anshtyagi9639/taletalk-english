import "server-only";
import { desc, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { isUuid } from "@/lib/books/queries";
import { out, outAll } from "@/lib/db/scoped";
import { findScenario, type FriendMessage, type FriendMode, type FriendSummary } from "@/lib/friend";
import { requireUserDb } from "@/lib/session";

export type FriendChat = {
  id: string;
  scenario: string;
  title: string;
  mode: FriendMode;
  track: boolean;
  messages: FriendMessage[];
  summary: FriendSummary | null;
  confidence: number | null;
  ended: boolean;
  updated_at: string;
};

/** One of MY friend chats (null if it is not mine or does not exist). */
export async function getFriendChat(id: string): Promise<FriendChat | null> {
  if (!isUuid(id)) return null;
  const db = await requireUserDb();
  const doc = await db.friend_chats.findOne({ where: eq(db.friend_chats.t.id, id) });
  if (!doc) return null;
  const c = out<FriendChat>(doc);
  return { ...c, summary: c.summary ?? null, confidence: c.confidence ?? null, track: c.track !== false };
}

export type FriendChatItem = { id: string; title: string; emoji: string; ended: boolean; updated_at: string; turns: number };

/** My recent friend chats, newest first. */
export async function getRecentFriendChats(limit = 12): Promise<FriendChatItem[]> {
  const db = await requireUserDb();
  const t = db.friend_chats.t;
  const docs = await db.friend_chats.select(
    { id: t.id, scenario: t.scenario, title: t.title, ended: t.ended, updated_at: t.updated_at, turns: userTurns(t.messages) },
    { orderBy: desc(t.updated_at), limit },
  );
  return outAll<FriendChatItem & { scenario: string }>(docs).map((c) => ({
    id: c.id,
    title: c.title,
    emoji: findScenario(c.scenario)?.emoji ?? "💬",
    ended: Boolean(c.ended),
    updated_at: c.updated_at,
    turns: Number(c.turns ?? 0),
  }));
}

/** How many of the messages are mine (role "user"), counted inside the database. */
function userTurns(messages: PgColumn): SQL<number> {
  return sql<number>`(select count(*)::int from jsonb_array_elements(${messages}) m where m->>'role' = 'user')`;
}

/** Small stats for the top of the page (only chats where I chose to save progress). */
export async function getFriendStats() {
  const db = await requireUserDb();
  const t = db.friend_chats.t;
  const pl = db.practice_log.t;
  const [agg, minutes] = await Promise.all([
    db.friend_chats.select(
      {
        chats: sql<number>`count(*)::int`,
        scenarios: sql<number>`count(distinct ${t.scenario})::int`,
        confidence: sql<number | null>`avg(${t.confidence})::float8`,
        messages: sql<number>`coalesce(sum(${userTurns(t.messages)}), 0)::int`,
      },
      { where: eq(t.track, true) },
    ),
    db.practice_log.select({ m: sql<number>`coalesce(sum(${pl.minutes}), 0)::int` }, { where: eq(pl.feature, "friend") }),
  ]);
  const a = agg[0];
  return {
    chats: Number(a?.chats ?? 0),
    messages: Number(a?.messages ?? 0),
    scenarios: Number(a?.scenarios ?? 0),
    confidence: a?.confidence == null ? null : Math.round(Number(a.confidence) * 10) / 10,
    minutes: Number(minutes[0]?.m ?? 0),
  };
}
