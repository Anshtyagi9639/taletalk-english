import "server-only";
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
  const doc = await db.friend_chats.findOne({ _id: id });
  if (!doc) return null;
  const c = out<FriendChat>(doc);
  return { ...c, summary: c.summary ?? null, confidence: c.confidence ?? null, track: c.track !== false };
}

export type FriendChatItem = { id: string; title: string; emoji: string; ended: boolean; updated_at: string; turns: number };

/** My recent friend chats, newest first. */
export async function getRecentFriendChats(limit = 12): Promise<FriendChatItem[]> {
  const db = await requireUserDb();
  const docs = await db.friend_chats
    .aggregate([
      { $sort: { updated_at: -1 } },
      { $limit: limit },
      {
        $project: {
          scenario: 1,
          title: 1,
          ended: 1,
          updated_at: 1,
          turns: { $size: { $filter: { input: "$messages", cond: { $eq: ["$$this.role", "user"] } } } },
        },
      },
    ])
    .toArray();
  return outAll<FriendChatItem & { scenario: string }>(docs).map((c) => ({
    id: c.id,
    title: c.title,
    emoji: findScenario(c.scenario)?.emoji ?? "💬",
    ended: Boolean(c.ended),
    updated_at: c.updated_at,
    turns: c.turns,
  }));
}

/** Small stats for the top of the page (only chats where I chose to save progress). */
export async function getFriendStats() {
  const db = await requireUserDb();
  const [agg, minutes] = await Promise.all([
    db.friend_chats
      .aggregate([
        { $match: { track: { $ne: false } } },
        {
          $group: {
            _id: null,
            chats: { $sum: 1 },
            scenarios: { $addToSet: "$scenario" },
            confidence: { $avg: "$confidence" },
            messages: { $sum: { $size: { $filter: { input: "$messages", cond: { $eq: ["$$this.role", "user"] } } } } },
          },
        },
      ])
      .toArray(),
    db.practice_log.aggregate([{ $match: { feature: "friend" } }, { $group: { _id: null, m: { $sum: "$minutes" } } }]).toArray(),
  ]);
  const a = agg[0];
  return {
    chats: (a?.chats as number) ?? 0,
    messages: (a?.messages as number) ?? 0,
    scenarios: ((a?.scenarios as string[]) ?? []).length,
    confidence: typeof a?.confidence === "number" ? Math.round(a.confidence * 10) / 10 : null,
    minutes: (minutes[0]?.m as number) ?? 0,
  };
}
