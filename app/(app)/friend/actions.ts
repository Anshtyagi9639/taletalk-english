"use server";

import { and, eq, sql } from "drizzle-orm";
import type { AiMessage } from "@/lib/ai";
import { aiAction, chat } from "@/lib/ai";
import { isUuid } from "@/lib/books/queries";
import { logDbError } from "@/lib/db/postgres";
import { out } from "@/lib/db/scoped";
import {
  findScenario,
  FRIEND_CONTEXT_MESSAGES,
  INTENTIONS,
  MAX_FRIEND_MESSAGES,
  type FriendCoach,
  type FriendMessage,
  type FriendMode,
  type FriendSummary,
  type Intention,
} from "@/lib/friend";
import { saveMistakes } from "@/lib/mistakes";
import { getProfile } from "@/lib/profile";
import { FRIEND_HELP_REPLY, FRIEND_NATURAL, FRIEND_OPENING, FRIEND_PROMPT_VERSION, FRIEND_SUMMARY, friendSystem } from "@/lib/prompts";
import { actionDb } from "@/lib/session";

type Fail = { ok: false; error: string };

/** Shown when a chat cannot be saved: practice still works, it is just not kept. */
const NOT_SAVED = "We could not save this chat right now (database problem). Please try again in a minute.";

// ---------------------------------------------------------------------------
// JSON schemas for the AI answers
// ---------------------------------------------------------------------------

const REPLY_SCHEMA = {
  name: "friend_reply",
  schema: { type: "object", additionalProperties: false, required: ["reply"], properties: { reply: { type: "string" } } },
};

const COACH_SCHEMA = {
  name: "friend_coach_reply",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["reply", "coach"],
    properties: {
      reply: { type: "string" },
      coach: {
        type: "object",
        additionalProperties: false,
        required: ["well", "natural", "expression", "next"],
        properties: { well: { type: "string" }, natural: { type: "string" }, expression: { type: "string" }, next: { type: "string" } },
      },
    },
  },
};

const HELP_SCHEMA = {
  name: "friend_help_reply",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["replies"],
    properties: {
      replies: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["text", "note"], properties: { text: { type: "string" }, note: { type: "string" } } },
      },
    },
  },
};

const NATURAL_SCHEMA = {
  name: "friend_natural",
  schema: { type: "object", additionalProperties: false, required: ["natural", "why"], properties: { natural: { type: "string" }, why: { type: "string" } } },
};

const SUMMARY_SCHEMA = {
  name: "friend_summary",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "went_well", "practise", "phrases"],
    properties: {
      summary: { type: "string" },
      went_well: { type: "array", items: { type: "string" } },
      practise: { type: "array", items: { type: "string" } },
      phrases: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["phrase", "meaning"], properties: { phrase: { type: "string" }, meaning: { type: "string" } } },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Chat = {
  id: string;
  scenario: string;
  mode: FriendMode;
  track: boolean;
  messages: FriendMessage[];
  ended: boolean;
};

/** The chat for the AI: last messages only; scenario notes become short context lines. */
function history(messages: FriendMessage[]): AiMessage[] {
  return messages.slice(-FRIEND_CONTEXT_MESSAGES).map((m) =>
    m.role === "note" ? { role: "user", content: `(Note for the AI: ${m.text})` } : { role: m.role, content: m.text },
  );
}

/** Plain, short spoken text (no markdown, not too long). */
function cleanReply(text: string) {
  return text.replace(/[*_#`]/g, "").replace(/\s+/g, " ").trim().slice(0, 1200);
}

function systemFor(chatDoc: Pick<Chat, "scenario" | "mode">, level: string) {
  const sc = findScenario(chatDoc.scenario) ?? findScenario("after-class")!;
  return { sc, task: friendSystem({ partner: sc.partner, scene: sc.scene, level, mode: chatDoc.mode }) };
}

async function loadChat(id: string) {
  if (!isUuid(id)) return null;
  const db = await actionDb();
  if (typeof db === "string") return { ok: false as const, error: db };
  try {
    const doc = await db.friend_chats.findOne({ where: eq(db.friend_chats.t.id, id), columns: ["scenario", "mode", "track", "messages", "ended"] });
    return doc ? { ok: true as const, db, chat: out<Chat>(doc) } : null;
  } catch (err) {
    logDbError("friend loadChat", err);
    return { ok: false as const, error: NOT_SAVED };
  }
}

const NOT_FOUND = "This chat was not found.";

// ---------------------------------------------------------------------------
// Start, send, change scenario, mode
// ---------------------------------------------------------------------------

/** Starts a chat: the partner says the first line. Returns the new chat id. */
export async function startFriendChat(input: { scenario: string; mode: FriendMode; track: boolean }): Promise<{ ok: true; id: string } | Fail> {
  const sc = findScenario(input.scenario);
  if (!sc) return { ok: false, error: "Please choose a scenario." };
  const mode: FriendMode = input.mode === "coach" ? "coach" : "talk";
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, error: db };
  const profile = await getProfile();

  const opening = await aiAction(() =>
    chat<{ reply: string }>({
      feature: "friend.start",
      persona: true,
      task: `${friendSystem({ partner: sc.partner, scene: sc.scene, level: profile.level, mode: "talk" })}\n\n${FRIEND_OPENING}`,
      input: "Start the conversation now.",
      schema: REPLY_SCHEMA,
      maxTokens: 500,
    }),
  );
  if (!opening.ok) return opening;

  const first: FriendMessage = { role: "assistant", name: sc.partner, text: cleanReply(opening.data.reply), at: new Date().toISOString() };
  try {
    const id = await db.friend_chats.insert({
      scenario: sc.id,
      title: sc.label,
      mode,
      track: input.track !== false,
      messages: [first],
      summary: null,
      confidence: null,
      ended: false,
      prompt_version: FRIEND_PROMPT_VERSION,
      updated_at: new Date(),
    });
    return { ok: true, id };
  } catch (err) {
    logDbError("startFriendChat", err);
    return { ok: false, error: NOT_SAVED };
  }
}

/** My message → the partner's reply (+ short coaching in Practise mode). */
export async function sendFriendMessage(
  id: string,
  text: string,
  voice: boolean,
): Promise<{ ok: true; user: FriendMessage; reply: FriendMessage } | Fail> {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return { ok: false, error: "Please type or say something." };
  if (t.length > 1500) return { ok: false, error: "That message is very long. Please send a shorter one." };

  const loaded = await loadChat(id);
  if (!loaded) return { ok: false, error: NOT_FOUND };
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { db, chat: c } = loaded;
  if (c.ended) return { ok: false, error: "This chat has ended. Start a new one any time." };
  if (c.messages.length >= MAX_FRIEND_MESSAGES) {
    return { ok: false, error: "This chat is very long now. Tap “New conversation” to keep talking (same scenario)." };
  }

  const profile = await getProfile();
  const { sc, task } = systemFor(c, profile.level);
  const coachMode = c.mode === "coach";
  const answer = await aiAction(() =>
    chat<{ reply: string; coach?: FriendCoach }>({
      feature: coachMode ? "friend.coach" : "friend.talk",
      persona: true,
      task: `${task}${voice ? "\n\nThe user's last message was spoken (speech-to-text): ignore punctuation and capital letters." : ""}`,
      input: [...history(c.messages), { role: "user", content: t }],
      schema: coachMode ? COACH_SCHEMA : REPLY_SCHEMA,
      maxTokens: coachMode ? 1200 : 600,
    }),
  );
  if (!answer.ok) return answer;

  const now = new Date().toISOString();
  const coach = coachMode && answer.data.coach ? cleanCoach(answer.data.coach, t) : undefined;
  const user: FriendMessage = { role: "user", text: t, voice, at: now, ...(coach ? { coach } : {}) };
  const reply: FriendMessage = { role: "assistant", name: sc.partner, text: cleanReply(answer.data.reply), at: now };

  try {
    const t = db.friend_chats.t;
    await db.friend_chats.update(eq(t.id, c.id), { messages: sql`${t.messages} || ${JSON.stringify([user, reply])}::jsonb`, updated_at: new Date() });
  } catch (err) {
    logDbError("sendFriendMessage", err);
    return { ok: false, error: NOT_SAVED };
  }
  // A natural version of my sentence → my mistakes notebook (only if I chose to save progress).
  if (coach?.natural && c.track) {
    await saveMistakes([{ wrong: t, right: coach.natural, reason: "More natural English (Talk to a Friend)", type: "word choice" }], "friend", db);
  }
  return { ok: true, user, reply };
}

function cleanCoach(c: FriendCoach, mine: string): FriendCoach {
  const natural = c.natural.trim();
  const same = natural.toLowerCase().replace(/[^a-z0-9]/g, "") === mine.toLowerCase().replace(/[^a-z0-9]/g, "");
  return {
    well: c.well.trim().slice(0, 300),
    natural: same ? "" : natural.slice(0, 600),
    expression: c.expression.trim().slice(0, 200),
    next: c.next.trim().slice(0, 300),
  };
}

/** Change the scenario in the middle of a chat: the chat goes on, the partner starts the new scene. */
export async function changeFriendScenario(id: string, scenario: string): Promise<{ ok: true; note: FriendMessage; reply: FriendMessage } | Fail> {
  const sc = findScenario(scenario);
  if (!sc) return { ok: false, error: "Please choose a scenario." };
  const loaded = await loadChat(id);
  if (!loaded) return { ok: false, error: NOT_FOUND };
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { db, chat: c } = loaded;
  if (c.ended) return { ok: false, error: "This chat has ended. Start a new one any time." };

  const profile = await getProfile();
  const opening = await aiAction(() =>
    chat<{ reply: string }>({
      feature: "friend.start",
      persona: true,
      task: `${friendSystem({ partner: sc.partner, scene: sc.scene, level: profile.level, mode: "talk" })}\n\n${FRIEND_OPENING}`,
      input: [...history(c.messages), { role: "user", content: `(Note for the AI: the user switched to a new scenario: "${sc.label}". Start this new scene now.)` }],
      schema: REPLY_SCHEMA,
      maxTokens: 500,
    }),
  );
  if (!opening.ok) return opening;
  const now = new Date().toISOString();
  const note: FriendMessage = { role: "note", text: `New scenario: ${sc.emoji} ${sc.label}`, at: now };
  const reply: FriendMessage = { role: "assistant", name: sc.partner, text: cleanReply(opening.data.reply), at: now };
  try {
    const t = db.friend_chats.t;
    await db.friend_chats.update(eq(t.id, c.id), {
      messages: sql`${t.messages} || ${JSON.stringify([note, reply])}::jsonb`,
      scenario: sc.id,
      title: sc.label,
      updated_at: new Date(),
    });
  } catch (err) {
    logDbError("changeFriendScenario", err);
    return { ok: false, error: NOT_SAVED };
  }
  return { ok: true, note, reply };
}

/** Switch between "Just Talk" and "Practise and Improve". */
export async function setFriendMode(id: string, mode: FriendMode): Promise<{ ok: boolean }> {
  if (!isUuid(id) || (mode !== "talk" && mode !== "coach")) return { ok: false };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false };
  try {
    const matched = await db.friend_chats.update(eq(db.friend_chats.t.id, id), { mode });
    return { ok: matched === 1 };
  } catch (err) {
    logDbError("setFriendMode", err);
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Help me reply · Make my English natural
// ---------------------------------------------------------------------------

export type ReplyOption = { text: string; note: string };

export async function helpMeReply(id: string, intention: Intention): Promise<{ ok: true; replies: ReplyOption[] } | Fail> {
  const intent = INTENTIONS.find((i) => i.id === intention);
  if (!intent) return { ok: false, error: "Please choose how you want to sound." };
  const loaded = await loadChat(id);
  if (!loaded) return { ok: false, error: NOT_FOUND };
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { chat: c } = loaded;
  const profile = await getProfile();
  const sc = findScenario(c.scenario) ?? findScenario("after-class")!;
  const transcript = c.messages
    .slice(-FRIEND_CONTEXT_MESSAGES)
    .map((m) => (m.role === "note" ? `[${m.text}]` : `${m.role === "user" ? "User" : sc.partner}: ${m.text}`))
    .join("\n");

  const res = await aiAction(() =>
    chat<{ replies: ReplyOption[] }>({
      feature: "friend.help",
      task: FRIEND_HELP_REPLY,
      input: `Scenario: ${sc.label} — ${sc.scene}\nUser's English level: ${profile.level}\nIntention: ${intent.label}\n\nConversation:\n${transcript}`,
      schema: HELP_SCHEMA,
      maxTokens: 900,
    }),
  );
  if (!res.ok) return res;
  const replies = res.data.replies
    .map((r) => ({ text: cleanReply(r.text).slice(0, 400), note: r.note.trim().slice(0, 120) }))
    .filter((r) => r.text)
    .slice(0, 3);
  if (replies.length === 0) return { ok: false, error: "No ideas came back. Please try again." };
  return { ok: true, replies };
}

export async function makeNatural(id: string, draft: string): Promise<{ ok: true; natural: string; why: string } | Fail> {
  const t = draft.trim();
  if (!t) return { ok: false, error: "Type your message first." };
  if (t.length > 1500) return { ok: false, error: "Please use a shorter message." };
  const loaded = await loadChat(id);
  if (!loaded) return { ok: false, error: NOT_FOUND };
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const sc = findScenario(loaded.chat.scenario);
  const last = loaded.chat.messages.filter((m) => m.role === "assistant").at(-1);
  const res = await aiAction(() =>
    chat<{ natural: string; why: string }>({
      feature: "friend.natural",
      task: FRIEND_NATURAL,
      input: `Situation: ${sc?.label ?? "friendly chat"}\n${last ? `They said: ${last.text}\n` : ""}My message: ${t}`,
      schema: NATURAL_SCHEMA,
      maxTokens: 500,
    }),
  );
  if (!res.ok) return res;
  return { ok: true, natural: cleanReply(res.data.natural) || t, why: res.data.why.trim().slice(0, 200) };
}

// ---------------------------------------------------------------------------
// Summary, confidence, end, delete
// ---------------------------------------------------------------------------

export async function summarizeFriendChat(id: string): Promise<{ ok: true; summary: FriendSummary } | Fail> {
  const loaded = await loadChat(id);
  if (!loaded) return { ok: false, error: NOT_FOUND };
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const { db, chat: c } = loaded;
  if (!c.messages.some((m) => m.role === "user")) return { ok: false, error: "Say something first, then ask for a summary." };
  const sc = findScenario(c.scenario);
  const transcript = c.messages
    .map((m) => (m.role === "note" ? `[${m.text}]` : `${m.role === "user" ? "User" : (m.name ?? "Partner")}: ${m.text}`))
    .join("\n")
    .slice(-12000);
  const res = await aiAction(() =>
    chat<FriendSummary>({ feature: "friend.summary", task: FRIEND_SUMMARY, input: `Scenario: ${sc?.label ?? ""}\n\n${transcript}`, schema: SUMMARY_SCHEMA, maxTokens: 1500 }),
  );
  if (!res.ok) return res;
  const summary: FriendSummary = {
    summary: res.data.summary.trim(),
    went_well: res.data.went_well.slice(0, 3),
    practise: res.data.practise.slice(0, 3),
    phrases: res.data.phrases.slice(0, 5),
  };
  await db.friend_chats.update(eq(db.friend_chats.t.id, c.id), { summary }).catch((err) => logDbError("friend summary save", err));
  if (c.track) {
    for (const p of summary.phrases) {
      await db.saved_phrases
        .insert({ situation: sc?.label ?? "Talk to a Friend", phrase: p.phrase.slice(0, 300), usage_note: p.meaning.slice(0, 300) })
        .catch(() => {}); // already saved: fine
    }
  }
  return { ok: true, summary };
}

/** "How confident did you feel?" 1-5 (optional, only if I chose to save progress). */
export async function rateConfidence(id: string, rating: number): Promise<{ ok: boolean }> {
  if (!isUuid(id) || !Number.isInteger(rating) || rating < 1 || rating > 5) return { ok: false };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false };
  try {
    const matched = await db.friend_chats.update(and(eq(db.friend_chats.t.id, id), eq(db.friend_chats.t.track, true)), { confidence: rating });
    return { ok: matched === 1 };
  } catch (err) {
    logDbError("rateConfidence", err);
    return { ok: false };
  }
}

export async function endFriendChat(id: string): Promise<{ ok: boolean }> {
  if (!isUuid(id)) return { ok: false };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false };
  try {
    const matched = await db.friend_chats.update(eq(db.friend_chats.t.id, id), { ended: true, updated_at: new Date() });
    return { ok: matched === 1 };
  } catch (err) {
    logDbError("endFriendChat", err);
    return { ok: false };
  }
}

/** Deletes one chat, or (id = "all") my whole Talk to a Friend history. Only ever my own chats. */
export async function deleteFriendChats(id: string | "all"): Promise<{ ok: boolean; deleted: number }> {
  if (id !== "all" && !isUuid(id)) return { ok: false, deleted: 0 };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, deleted: 0 };
  try {
    const deleted = id === "all" ? await db.friend_chats.delete() : await db.friend_chats.delete(eq(db.friend_chats.t.id, id));
    return { ok: true, deleted };
  } catch (err) {
    logDbError("deleteFriendChats", err);
    return { ok: false, deleted: 0 };
  }
}
