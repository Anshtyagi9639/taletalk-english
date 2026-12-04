"use server";

import { aiAction, chat } from "@/lib/ai";
import { isUuid } from "@/lib/books/queries";
import {
  EXPERIENCE,
  MODES,
  type AnswerFeedback,
  type InterviewMode,
  type InterviewQuestion,
  type InterviewReport,
  type InterviewTurn,
} from "@/lib/interview";
import { MISTAKE_TYPES, saveMistakes } from "@/lib/mistakes";
import { getProfile } from "@/lib/profile";
import { INTERVIEW_FEEDBACK, INTERVIEW_QUESTIONS, INTERVIEW_REPORT } from "@/lib/prompts";
import { eq } from "drizzle-orm";
import { logDbError } from "@/lib/db/postgres";
import { out } from "@/lib/db/scoped";
import { updateProfile } from "@/lib/profile";
import { actionDb } from "@/lib/session";

type Fail = { ok: false; error: string };
const clamp = (n: number) => Math.min(10, Math.max(0, Math.round(Number(n) || 0)));

const SAVE_FAILED = "Could not save. Please try again.";

// ---------------------------------------------------------------------------
// My interview profile
// ---------------------------------------------------------------------------

export async function saveInterviewProfile(input: { role: string; topics: string[]; experience: string }) {
  const db = await actionDb();
  if (typeof db === "string") return { ok: false as const, error: db };
  const topics = input.topics.map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 12);
  const experience = (EXPERIENCE as readonly string[]).includes(input.experience) ? input.experience : null;
  try {
    await updateProfile(db, { interview_role: input.role.trim().slice(0, 80) || null, interview_topics: topics, experience_level: experience });
    return { ok: true as const };
  } catch (err) {
    logDbError("saveInterviewProfile", err);
    return { ok: false as const, error: SAVE_FAILED };
  }
}

// ---------------------------------------------------------------------------
// Start → answer → end
// ---------------------------------------------------------------------------

const QUESTIONS_SCHEMA = {
  name: "interview_questions",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["questions"],
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["question", "type", "hint"],
          properties: { question: { type: "string" }, type: { type: "string" }, hint: { type: "string" } },
        },
      },
    },
  },
};

export async function startInterview(mode: InterviewMode): Promise<{ ok: true; id: string } | Fail> {
  const info = MODES.find((m) => m.id === mode);
  if (!info) return { ok: false, error: "Please choose a type of interview." };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false, error: db };
  const profile = await getProfile();
  const { role, topics, experience } = profile.interview;
  if (mode !== "hr" && !role) return { ok: false, error: "Please add your job role first (at the top of this page)." };

  const res = await aiAction(() =>
    chat<{ questions: InterviewQuestion[] }>({
      feature: "interview.questions",
      task: INTERVIEW_QUESTIONS,
      input: [
        `Mode: ${mode}`,
        `Number of questions: ${info.count}`,
        `Job role: ${role || "any office job"}`,
        `Experience: ${experience || "not given"}`,
        topics.length ? `Topics the learner is learning: ${topics.join(", ")}` : "",
        `Learner's English level: ${profile.level}`,
      ]
        .filter(Boolean)
        .join("\n"),
      schema: QUESTIONS_SCHEMA,
      maxTokens: 2000,
    }),
  );
  if (!res.ok) return res;
  const questions = res.data.questions
    .filter((q) => q.question?.trim())
    .slice(0, info.count)
    .map((q) => ({ question: q.question.trim(), type: q.type, hint: q.hint }));
  if (questions.length === 0) return { ok: false, error: "No questions came back. Please try again." };

  try {
    const now = new Date();
    const id = await db.interview_sessions.insert({ mode, role: role || null, questions, turns: [], report: null, ended: false, updated_at: now });
    return { ok: true, id };
  } catch (err) {
    logDbError("startInterview", err);
    return { ok: false, error: "Could not start the interview. Please try again." };
  }
}

const FEEDBACK_SCHEMA = {
  name: "answer_feedback",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["content", "grammar", "confidence", "better_answer"],
    properties: {
      content: {
        type: "object",
        additionalProperties: false,
        required: ["score", "comment"],
        properties: { score: { type: "integer" }, comment: { type: "string" } },
      },
      grammar: {
        type: "object",
        additionalProperties: false,
        required: ["corrected", "mistakes"],
        properties: {
          corrected: { type: "string" },
          mistakes: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["wrong", "right", "type", "reason"],
              properties: {
                wrong: { type: "string" },
                right: { type: "string" },
                type: { type: "string", enum: [...MISTAKE_TYPES] },
                reason: { type: "string" },
              },
            },
          },
        },
      },
      confidence: {
        type: "object",
        additionalProperties: false,
        required: ["comment", "weak_phrases"],
        properties: {
          comment: { type: "string" },
          weak_phrases: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["said", "better"],
              properties: { said: { type: "string" }, better: { type: "string" } },
            },
          },
        },
      },
      better_answer: { type: "string" },
    },
  },
};

type Session = {
  id: string;
  mode: InterviewMode;
  role: string | null;
  questions: InterviewQuestion[];
  turns: InterviewTurn[];
  ended: boolean;
};

async function loadSession(id: string) {
  if (!isUuid(id)) return null;
  const db = await actionDb();
  if (typeof db === "string") return null;
  const doc = await db.interview_sessions
    .findOne({ where: eq(db.interview_sessions.t.id, id), columns: ["mode", "role", "questions", "turns", "ended"] })
    .catch((err) => (logDbError("loadSession", err), null));
  return doc ? { db, session: out<Session>(doc) } : null;
}

/** My answer to question `index` → feedback (content, grammar, confidence, better answer). */
export async function answerQuestion(
  sessionId: string,
  index: number,
  answer: string,
  voice: boolean,
): Promise<{ ok: true; turn: InterviewTurn } | Fail> {
  const a = answer.trim().replace(/\s+/g, " ");
  if (a.split(/\s+/).length < 3) return { ok: false, error: "Please give a longer answer (at least one full sentence)." };
  if (a.length > 4000) return { ok: false, error: "That answer is very long. Please keep it under about 2 minutes." };

  const loaded = await loadSession(sessionId);
  if (!loaded) return { ok: false, error: "This interview was not found." };
  const { db, session } = loaded;
  const q = session.questions[index];
  if (!q || session.ended) return { ok: false, error: "This question is not available." };

  const profile = await getProfile();
  const res = await aiAction(() =>
    chat<AnswerFeedback>({
      feature: "interview.feedback",
      task: INTERVIEW_FEEDBACK,
      hindi: profile.hindiHelp,
      input: [
        `Job role: ${session.role ?? "any office job"} · Experience: ${profile.interview.experience || "not given"}`,
        `Learner's English level: ${profile.level}`,
        `Question (${q.type}): ${q.question}`,
        `Answer (${voice ? "spoken" : "typed"}): ${a}`,
      ].join("\n"),
      schema: FEEDBACK_SCHEMA,
      maxTokens: 3000,
    }),
  );
  if (!res.ok) return res;
  const feedback = res.data;
  feedback.content.score = clamp(feedback.content.score);

  const turn: InterviewTurn = { index, answer: a, voice, feedback, at: new Date().toISOString() };
  const turns = [...session.turns.filter((t) => t.index !== index), turn].sort((x, y) => x.index - y.index);
  try {
    await db.interview_sessions.update(eq(db.interview_sessions.t.id, session.id), { turns, updated_at: new Date() });
  } catch (err) {
    logDbError("answerQuestion", err);
    return { ok: false, error: "Could not save your answer. Please try again." };
  }
  await saveMistakes(feedback.grammar.mistakes, "interview", db);
  return { ok: true, turn };
}

const REPORT_SCHEMA = {
  name: "interview_report",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["score", "overall", "strengths", "improve"],
    properties: {
      score: { type: "integer" },
      overall: { type: "string" },
      strengths: { type: "array", items: { type: "string" } },
      improve: { type: "array", items: { type: "string" } },
    },
  },
};

/** End report: score, strengths, 3 things to improve. */
export async function endInterview(sessionId: string): Promise<{ ok: true; report: InterviewReport } | Fail> {
  const loaded = await loadSession(sessionId);
  if (!loaded) return { ok: false, error: "This interview was not found." };
  const { db, session } = loaded;
  if (session.turns.length === 0) return { ok: false, error: "Answer at least one question first." };

  const res = await aiAction(() =>
    chat<InterviewReport>({
      feature: "interview.report",
      task: INTERVIEW_REPORT,
      input: session.turns
        .map((t) => `Q: ${session.questions[t.index]?.question}\nA: ${t.answer}\nContent score: ${t.feedback?.content.score ?? "?"}/10`)
        .join("\n\n")
        .slice(0, 14000),
      schema: REPORT_SCHEMA,
      maxTokens: 1500,
    }),
  );
  if (!res.ok) return res;
  const report: InterviewReport = {
    score: clamp(res.data.score),
    overall: res.data.overall,
    strengths: res.data.strengths.slice(0, 3),
    improve: res.data.improve.slice(0, 3),
  };
  await db.interview_sessions
    .update(eq(db.interview_sessions.t.id, session.id), { report, ended: true, updated_at: new Date() })
    .catch((err) => logDbError("endInterview", err));
  return { ok: true, report };
}

// ---------------------------------------------------------------------------
// Answer Bank
// ---------------------------------------------------------------------------

export async function saveToAnswerBank(input: {
  question: string;
  category: string;
  myAnswer: string;
  improved: string;
  note: string;
}) {
  const question = input.question.trim().slice(0, 500);
  const myAnswer = input.myAnswer.trim().slice(0, 4000);
  if (!question || !myAnswer) return { ok: false as const, error: "Nothing to save." };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false as const, error: db };
  try {
    await db.answer_bank.insert({
      question,
      category: input.category.slice(0, 30) || null,
      my_answer: myAnswer,
      improved_answer: input.improved.trim().slice(0, 4000) || null,
      feedback: input.note.trim().slice(0, 500) || null,
      updated_at: new Date(),
    });
    return { ok: true as const };
  } catch (err) {
    logDbError("saveToAnswerBank", err);
    return { ok: false as const, error: SAVE_FAILED };
  }
}

export async function updateAnswer(id: string, improved: string) {
  if (!isUuid(id)) return { ok: false as const };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false as const };
  try {
    const matched = await db.answer_bank.update(eq(db.answer_bank.t.id, id), { improved_answer: improved.trim().slice(0, 4000), updated_at: new Date() });
    return { ok: matched === 1 };
  } catch (err) {
    logDbError("updateAnswer", err);
    return { ok: false as const };
  }
}

export async function deleteAnswer(id: string) {
  if (!isUuid(id)) return { ok: false as const };
  const db = await actionDb();
  if (typeof db === "string") return { ok: false as const };
  try {
    const deleted = await db.answer_bank.delete(eq(db.answer_bank.t.id, id));
    return { ok: deleted === 1 };
  } catch (err) {
    logDbError("deleteAnswer", err);
    return { ok: false as const };
  }
}
