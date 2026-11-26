import "server-only";
import { isUuid } from "@/lib/books/queries";
import { out } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";
import type { TalkMessage, TalkSummary } from "@/lib/talk";

export type Conversation = {
  id: string;
  kind: "topic" | "roleplay";
  topic: string;
  title: string;
  messages: TalkMessage[];
  summary: TalkSummary | null;
  ended: boolean;
  updated_at: string;
};

export async function getConversation(id: string): Promise<Conversation | null> {
  if (!isUuid(id)) return null;
  const db = await requireUserDb();
  const doc = await db.conversations.findOne({ _id: id }, { projection: { kind: 1, topic: 1, title: 1, messages: 1, summary: 1, ended: 1, updated_at: 1 } });
  return doc ? out<Conversation>(doc) : null;
}

export type ConversationListItem = {
  id: string;
  title: string;
  ended: boolean;
  updated_at: string;
  messageCount: number;
  summary: string | null;
};

/** My recent chats (newest first). */
export async function getRecentConversations(limit = 8): Promise<ConversationListItem[]> {
  const db = await requireUserDb();
  const docs = await db.conversations
    .find({}, { projection: { title: 1, ended: 1, updated_at: 1, messages: 1, summary: 1 }, sort: { updated_at: -1 }, limit })
    .toArray();
  return docs.map((d) => out<Conversation>(d)).map((c) => ({
    id: c.id,
    title: c.title,
    ended: c.ended,
    updated_at: c.updated_at,
    messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
    summary: (c.summary as TalkSummary | null)?.summary ?? null,
  }));
}
