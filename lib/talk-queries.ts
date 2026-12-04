import "server-only";
import { desc, eq, sql } from "drizzle-orm";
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
  const doc = await db.conversations.findOne({
    where: eq(db.conversations.t.id, id),
    columns: ["kind", "topic", "title", "messages", "summary", "ended", "updated_at"],
  });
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
  const t = db.conversations.t;
  // Only the count and the summary line (not every message) leave the database.
  const rows = await db.conversations.select(
    {
      id: t.id,
      title: t.title,
      ended: t.ended,
      updated_at: t.updated_at,
      messageCount: sql<number>`jsonb_array_length(${t.messages})`,
      summary: sql<string | null>`${t.summary} ->> 'summary'`,
    },
    { orderBy: desc(t.updated_at), limit },
  );
  return rows.map((r) => ({ ...r, updated_at: r.updated_at.toISOString(), messageCount: Number(r.messageCount ?? 0), summary: r.summary ?? null }));
}
