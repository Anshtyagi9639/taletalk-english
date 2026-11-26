import "server-only";
import { isUuid } from "@/lib/books/queries";
import type { InterviewMode, InterviewQuestion, InterviewReport, InterviewTurn } from "@/lib/interview";
import { out, outAll } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";

export type InterviewSession = {
  id: string;
  mode: InterviewMode;
  role: string | null;
  questions: InterviewQuestion[];
  turns: InterviewTurn[];
  report: InterviewReport | null;
  ended: boolean;
  created_at: string;
};

export async function getInterviewSession(id: string): Promise<InterviewSession | null> {
  if (!isUuid(id)) return null;
  const db = await requireUserDb();
  const doc = await db.interview_sessions.findOne({ _id: id });
  return doc ? out<InterviewSession>(doc) : null;
}

export async function getRecentInterviews(limit = 6) {
  const db = await requireUserDb();
  const docs = await db.interview_sessions.find({}, { sort: { created_at: -1 }, limit }).toArray();
  return outAll<InterviewSession>(docs);
}

export type BankItem = {
  id: string;
  question: string;
  category: string | null;
  my_answer: string;
  improved_answer: string | null;
  feedback: string | null;
  updated_at: string;
};

export async function getAnswerBank(): Promise<BankItem[]> {
  const db = await requireUserDb();
  const docs = await db.answer_bank
    .find({}, { projection: { question: 1, category: 1, my_answer: 1, improved_answer: 1, feedback: 1, updated_at: 1 }, sort: { updated_at: -1 }, limit: 200 })
    .toArray();
  return outAll<BankItem>(docs);
}
