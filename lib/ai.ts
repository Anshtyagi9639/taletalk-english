import "server-only";
import OpenAI from "openai";
import { gte, lt } from "drizzle-orm";
import { DB_DOWN, isDbDown, logDbError } from "@/lib/db/postgres";
import type { UserDb } from "@/lib/db/scoped";
import { userDb } from "@/lib/session";
import { GRAMMAR_CHECK, systemPrompt } from "@/lib/prompts";

/**
 * All AI calls go through this file (server only: API keys never reach the browser).
 * Providers:
 *   - Text + images: OpenAI API (OPENAI_API_KEY, OPENAI_MODEL). Paid per use (API billing,
 *     separate from a ChatGPT subscription).
 *   - Backup for text: Groq free tier (GROQ_MODEL). Used automatically when OpenAI is
 *     out of credit, over its rate limit, busy, or not set up. (Groq cannot read images.)
 *   - Speech-to-text: Groq Whisper (GROQ_STT_MODEL), free tier.
 *   - Voices are NOT here: they run free in the browser (Kokoro, see lib/tts/).
 * Every call: checks login → our own rate limit → provider → saves usage in `ai_usage`.
 *
 *   chat()          text answers (optionally JSON with a schema)
 *   checkGrammar()  corrected text + list of mistakes + score
 *   transcribe()    speech → text
 *   readImage()     photo → text / JSON (e.g. book title + author)
 *
 * Privacy: features only send English practice text — never passwords or private data.
 */

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Our own limits per user (counted in ai_usage): protects the OpenAI bill and the free Groq tier. */
const LIMITS = { perMinute: 20, perDay: 1500 };
const TIMEOUT_MS = 60_000;

const GROQ_URL = "https://api.groq.com/openai/v1";

/** Friendly error. `message` is safe to show to the user. */
export class AiError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AiError";
  }
}

type Provider = "openai" | "groq";

/** An error from OpenAI or Groq, with the HTTP status (and OpenAI's error code, e.g. "insufficient_quota"). */
class ProviderError extends Error {
  constructor(
    readonly provider: Provider,
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

const DAILY_LIMIT = "Daily AI limit reached. Please try again later (it resets every day).";
const NO_CREDIT = "Your OpenAI account has no API credit. Add credit at platform.openai.com → Billing (a ChatGPT subscription does not include API use).";

type KeyCheck = { name: string; prefixes: string[]; url: string };
const KEYS = {
  // OpenAI secret keys: "sk-proj-…" (project keys) or older "sk-…".
  openai: { name: "OPENAI_API_KEY", prefixes: ["sk-"], url: "platform.openai.com → API keys" },
  groq: { name: "GROQ_API_KEY", prefixes: ["gsk_"], url: "console.groq.com → API Keys" },
} satisfies Record<string, KeyCheck>;

/** The key from .env.local, or null if it is not set. Throws on common copy-paste mistakes. */
function key(which: keyof typeof KEYS): string | null {
  const k = KEYS[which];
  const value = (process.env[k.name] ?? "").trim();
  if (!value || value.endsWith("...")) return null;
  if (/^["']|["']$/.test(value)) throw new AiError(`Remove the quotes around ${k.name} in .env.local (write it without " or ').`);
  if (/\s/.test(value)) throw new AiError(`${k.name} in .env.local has a space or line break inside. Copy it again in one piece.`);
  if (!k.prefixes.some((p) => value.startsWith(p))) {
    throw new AiError(`${k.name} does not look right (it should start with ${k.prefixes.join(" or ")}). Get a key at ${k.url}.`);
  }
  return value;
}

/** Default tested Nov 2026: strict JSON + reads images. Change with OPENAI_MODEL (see .env.example). */
const openaiModel = () => process.env.OPENAI_MODEL?.trim() || "gpt-6-luna";
const groqModel = () => process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-120b";
const groqSttModel = () => process.env.GROQ_STT_MODEL?.trim() || "whisper-large-v3-turbo";

// ---------------------------------------------------------------------------
// Login, rate limit and usage
// ---------------------------------------------------------------------------

type Ctx = { db: UserDb; userId: string };

async function guard(): Promise<Ctx> {
  let db: UserDb | null;
  try {
    db = await userDb();
  } catch (err) {
    if (isDbDown(err)) throw new AiError(DB_DOWN, { cause: err });
    throw err;
  }
  if (!db) throw new AiError("Please log in again.");

  const since = (ms: number) => new Date(Date.now() - ms);
  const count = (from: Date) => db.ai_usage.count(gte(db.ai_usage.t.created_at, from));
  let lastMinute: number, lastDay: number;
  try {
    [lastMinute, lastDay] = await Promise.all([count(since(60_000)), count(since(86_400_000))]);
  } catch (err) {
    logDbError("ai guard", err);
    throw new AiError(DB_DOWN, { cause: err });
  }
  if (lastMinute >= LIMITS.perMinute) throw new AiError("You are going very fast! Please wait one minute.");
  if (lastDay >= LIMITS.perDay) throw new AiError(DAILY_LIMIT);
  return { db, userId: db.userId };
}

type Usage = { inputTokens?: number; outputTokens?: number; audioSeconds?: number };

/** Usage rows are only needed for limits and the monthly count: older ones are deleted (keeps the free database small). */
const KEEP_USAGE_DAYS = 180;
/** When this server instance last deleted old usage rows (at most once a day; replaces MongoDB's TTL index). */
let lastUsageCleanup = 0;

async function logUsage(ctx: Ctx, feature: string, model: string, u: Usage) {
  if (Date.now() - lastUsageCleanup > 86_400_000) {
    lastUsageCleanup = Date.now();
    void ctx.db.ai_usage
      .delete(lt(ctx.db.ai_usage.t.created_at, new Date(Date.now() - KEEP_USAGE_DAYS * 86_400_000)))
      .catch((err) => logDbError("ai_usage cleanup", err));
  }
  try {
    await ctx.db.ai_usage.insert({
      feature,
      model,
      input_tokens: u.inputTokens ?? 0,
      output_tokens: u.outputTokens ?? 0,
      audio_seconds: u.audioSeconds ?? 0,
      cost_usd: 0, // not tracked here: see platform.openai.com → Usage for the real OpenAI cost
    });
  } catch (err) {
    logDbError("ai_usage insert", err); // never fail the request because of the log
  }
}

/** Turns any error into a simple message. */
function friendly(err: unknown): AiError {
  if (err instanceof AiError) return err;
  if (err instanceof ProviderError) {
    console.error(`${err.provider} error ${err.status}:`, err.message.slice(0, 300));
    const name = err.provider === "openai" ? "OpenAI" : "Groq";
    const k = KEYS[err.provider];
    if (err.code === "insufficient_quota") return new AiError(NO_CREDIT, { cause: err });
    if (err.status === 429) return new AiError(DAILY_LIMIT, { cause: err });
    if (err.status === 401 || err.status === 403 || /api[_ ]?key/i.test(err.message)) {
      return new AiError(`The ${name} key is not correct. Make a new key at ${k.url}, put it in .env.local as ${k.name}=…, then restart the app.`, { cause: err });
    }
    if (err.status === 404 || err.code === "model_not_found" || /model/i.test(err.message) && /not.*(found|exist|supported)/i.test(err.message)) {
      return new AiError(`${name} does not know this model name. Please check ${err.provider === "openai" ? "OPENAI_MODEL" : "GROQ_MODEL"} in .env.local.`, { cause: err });
    }
    if (err.status >= 500 || err.status === 0) return new AiError("The AI service is busy. Please try again in a minute.", { cause: err });
    return new AiError("The AI could not answer this. Please try again.", { cause: err });
  }
  console.error("AI call failed:", err);
  return new AiError("The AI could not answer. Please check your internet and try again.", { cause: err });
}

async function post(provider: Provider, url: string, init: RequestInit) {
  let res: Response;
  try {
    res = await fetch(url, { ...init, method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  } catch (err) {
    throw new ProviderError(provider, 0, err instanceof Error ? err.message : "network error");
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new ProviderError(provider, res.status, body.slice(0, 1000));
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// The two providers
// ---------------------------------------------------------------------------

/** One message. `image` is a data URL ("data:image/jpeg;base64,..."). */
export type AiMessage = { role: "user" | "assistant"; content: string; image?: string };
export type JsonSchema = { name: string; schema: Record<string, unknown> };

type Request = { system: string; messages: AiMessage[]; schema?: JsonSchema; maxTokens: number };
type Answer = { text: string; model: string; inputTokens?: number; outputTokens?: number };

let openaiClient: { key: string; client: OpenAI } | null = null;

/** One SDK client per key (no automatic retries: on failure we switch to Groq instead). */
function openai(apiKey: string) {
  if (openaiClient?.key !== apiKey) openaiClient = { key: apiKey, client: new OpenAI({ apiKey, maxRetries: 0, timeout: TIMEOUT_MS }) };
  return openaiClient.client;
}

/** Models that refused `reasoning_effort` (non-reasoning models): remembered until restart. */
const noReasoningEffort = new Set<string>();

async function callOpenAI(apiKey: string, req: Request): Promise<Answer> {
  const model = openaiModel();
  const useEffort = !noReasoningEffort.has(model);
  let data: OpenAI.Chat.Completions.ChatCompletion;
  try {
    data = await openai(apiKey).chat.completions.create({
      model,
      messages: [
        { role: "system", content: req.system },
        ...req.messages.map((m): OpenAI.Chat.Completions.ChatCompletionMessageParam =>
          m.role === "assistant"
            ? { role: "assistant", content: m.content }
            : {
                role: "user",
                content: m.image
                  ? [
                      { type: "text", text: m.content },
                      { type: "image_url", image_url: { url: m.image } },
                    ]
                  : m.content,
              },
        ),
      ],
      // Reasoning models "think" first; leave room for that.
      max_completion_tokens: req.maxTokens * 2,
      // "low" keeps answers fast on reasoning models; dropped automatically for models without it.
      ...(useEffort && { reasoning_effort: "low" as const }),
      ...(req.schema && { response_format: { type: "json_schema" as const, json_schema: { ...req.schema, strict: true } } }),
    });
  } catch (err) {
    if (err instanceof OpenAI.APIError) {
      if (useEffort && err.status === 400 && /reasoning/i.test(err.message)) {
        noReasoningEffort.add(model);
        return callOpenAI(apiKey, req);
      }
      throw new ProviderError("openai", err.status ?? 0, err.message.slice(0, 1000), typeof err.code === "string" ? err.code : undefined);
    }
    // Timeout or network problem (the message never contains the key).
    throw new ProviderError("openai", 0, err instanceof Error ? err.message : "network error");
  }

  const choice = data.choices?.[0];
  if (choice?.message?.refusal) throw new AiError("Sorry, the AI cannot help with this text.");
  const text = choice?.message?.content?.trim();
  if (!text) {
    if (choice?.finish_reason === "length") throw new AiError("The answer was too long. Please try a shorter text.");
    if (choice?.finish_reason === "content_filter") throw new AiError("Sorry, the AI cannot help with this text.");
    throw new ProviderError("openai", 502, `empty answer (${choice?.finish_reason ?? "no choice"})`);
  }
  return { text, model: data.model || model, inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens };
}

async function callGroq(apiKey: string, req: Request): Promise<Answer> {
  const model = groqModel();
  const data = await post("groq", `${GROQ_URL}/chat/completions`, {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.content }))],
      max_completion_tokens: req.maxTokens * 2,
      // gpt-oss models "think" first; "low" keeps answers fast.
      ...(/gpt-oss/.test(model) && { reasoning_effort: "low" }),
      ...(req.schema && { response_format: { type: "json_schema", json_schema: { ...req.schema, strict: true } } }),
    }),
  });
  const choice = data.choices?.[0];
  const text = choice?.message?.content?.trim();
  if (!text) {
    if (choice?.finish_reason === "length") throw new AiError("The answer was too long. Please try a shorter text.");
    throw new ProviderError("groq", 502, "empty answer");
  }
  return { text, model, inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens };
}

/**
 * OpenAI first; Groq (free) if OpenAI is out of credit, rate-limited, busy, broken, or not set up.
 * Images need OpenAI (Groq cannot read images).
 */
async function complete(req: Request): Promise<Answer> {
  const groqKey = key("groq");
  const hasImage = req.messages.some((m) => m.image);
  let openaiKey: string | null;
  try {
    openaiKey = key("openai");
  } catch (err) {
    // A broken OpenAI key should not stop the app when Groq can answer.
    if (!groqKey || hasImage) throw err;
    console.warn("OpenAI key problem, using Groq:", (err as Error).message);
    openaiKey = null;
  }
  if (!openaiKey && (!groqKey || hasImage)) {
    throw new AiError(
      hasImage
        ? "Reading photos needs an OpenAI key. Add OPENAI_API_KEY to .env.local (platform.openai.com → API keys)."
        : "AI is not set up yet. Add OPENAI_API_KEY (and a free GROQ_API_KEY as backup) to .env.local.",
    );
  }
  if (openaiKey) {
    try {
      return await callOpenAI(openaiKey, req);
    } catch (err) {
      if (err instanceof AiError || !groqKey || hasImage) throw err;
      console.warn("OpenAI failed, trying Groq:", err instanceof ProviderError ? `${err.status} ${err.code ?? ""} ${err.message.slice(0, 120)}` : err);
      try {
        return await callGroq(groqKey, req);
      } catch (groqErr) {
        // Both over their limit → one clear message (or the OpenAI "no credit" message).
        if (err instanceof ProviderError && groqErr instanceof ProviderError && err.status === 429 && groqErr.status === 429) {
          throw new AiError(err.code === "insufficient_quota" ? NO_CREDIT : DAILY_LIMIT);
        }
        throw groqErr instanceof ProviderError && groqErr.status === 429 ? err : groqErr;
      }
    }
  }
  return callGroq(groqKey!, req);
}

/** Parses a JSON answer (also when it comes inside ```json fences). */
function parseJson<T>(text: string): T {
  const clean = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return JSON.parse(clean) as T;
  } catch (err) {
    throw new AiError("The AI answer was broken. Please try again.", { cause: err });
  }
}

// ---------------------------------------------------------------------------
// chat()
// ---------------------------------------------------------------------------

export type ChatOptions = {
  /** Short name saved in ai_usage, e.g. "reader.word". */
  feature: string;
  /** The task part of the system prompt (STYLE is added automatically). */
  task: string;
  /** Add Hindi help to the system prompt. */
  hindi?: boolean;
  /** One user message, or a whole conversation. */
  input: string | AiMessage[];
  /** If set, the answer is JSON that matches this schema. */
  schema?: JsonSchema;
  /** Rough upper limit for the answer length (tokens). */
  maxTokens?: number;
  /** true: `task` is a whole persona (e.g. the friend), so the teacher STYLE is not added. */
  persona?: boolean;
};

export async function chat(opts: ChatOptions & { schema?: undefined }): Promise<string>;
export async function chat<T>(opts: ChatOptions & { schema: JsonSchema }): Promise<T>;
export async function chat<T>(opts: ChatOptions): Promise<T | string> {
  const ctx = await guard();
  try {
    const answer = await complete({
      system: systemPrompt(opts.task, opts.hindi, !opts.persona),
      messages: typeof opts.input === "string" ? [{ role: "user", content: opts.input }] : opts.input,
      schema: opts.schema,
      maxTokens: opts.maxTokens ?? 1500,
    });
    await logUsage(ctx, opts.feature, answer.model, { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens });
    return opts.schema ? parseJson<T>(answer.text) : answer.text;
  } catch (err) {
    throw friendly(err);
  }
}

// ---------------------------------------------------------------------------
// checkGrammar()
// ---------------------------------------------------------------------------

export type MistakeType =
  | "tense" | "article" | "preposition" | "word choice" | "spelling" | "punctuation" | "word order" | "other";

export type GrammarResult = {
  corrected: string;
  mistakes: { wrong: string; right: string; type: MistakeType; reason: string }[];
  score: number;
};

const GRAMMAR_SCHEMA: JsonSchema = {
  name: "grammar_check",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["corrected", "mistakes", "score"],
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
            type: {
              type: "string",
              enum: ["tense", "article", "preposition", "word choice", "spelling", "punctuation", "word order", "other"],
            },
            reason: { type: "string" },
          },
        },
      },
      score: { type: "integer" }, // 0-10 (asked in the prompt)
    },
  },
};

export async function checkGrammar(text: string, opts: { feature?: string; hindi?: boolean } = {}) {
  return chat<GrammarResult>({
    feature: opts.feature ?? "grammar",
    task: GRAMMAR_CHECK,
    hindi: opts.hindi,
    input: text.slice(0, 6000),
    schema: GRAMMAR_SCHEMA,
    maxTokens: 3000,
  });
}

// ---------------------------------------------------------------------------
// transcribe()  (speech → text, Groq Whisper, free)
// ---------------------------------------------------------------------------

/**
 * Turns a recording into text. On purpose we do NOT send the sentence the learner
 * was trying to say: a hint would make the model "hear" the right words and hide mistakes.
 */
export async function transcribe(
  audio: Blob,
  opts: { feature: string; durationSeconds?: number; fileName?: string },
): Promise<string> {
  const ctx = await guard();
  if (audio.size > 25 * 1024 * 1024) throw new AiError("This recording is too long. Please record a shorter one.");
  try {
    const groqKey = key("groq");
    if (!groqKey) throw new AiError("Speech checking needs a free Groq key. Add GROQ_API_KEY to .env.local (console.groq.com → API Keys).");
    const model = groqSttModel();
    const form = new FormData();
    form.append("file", new Blob([await audio.arrayBuffer()], { type: audio.type || "audio/webm" }), opts.fileName ?? "speech.webm");
    form.append("model", model);
    form.append("language", "en");
    form.append("response_format", "json");
    const data = await post("groq", `${GROQ_URL}/audio/transcriptions`, { headers: { Authorization: `Bearer ${groqKey}` }, body: form });
    await logUsage(ctx, opts.feature, model, { audioSeconds: opts.durationSeconds ?? 0 });
    return String(data.text ?? "").trim();
  } catch (err) {
    throw friendly(err);
  }
}

// ---------------------------------------------------------------------------
// readImage()  (photo → text or JSON, OpenAI)
// ---------------------------------------------------------------------------

type ImageOptions = {
  feature: string;
  task: string;
  /** A data URL ("data:image/jpeg;base64,..."). */
  image: string;
  question: string;
};

export async function readImage(opts: ImageOptions): Promise<string>;
export async function readImage<T>(opts: ImageOptions & { schema: JsonSchema }): Promise<T>;
export async function readImage<T>(opts: ImageOptions & { schema?: JsonSchema }): Promise<T | string> {
  const input: AiMessage[] = [{ role: "user", content: opts.question, image: opts.image }];
  return opts.schema
    ? chat<T>({ feature: opts.feature, task: opts.task, input, schema: opts.schema })
    : chat({ feature: opts.feature, task: opts.task, input });
}

/** Settings → AI check: one tiny request to ONE provider (to test each key on its own). */
export async function pingProvider(which: Provider): Promise<{ model: string; answer: string }> {
  const ctx = await guard();
  try {
    const apiKey = key(which);
    if (!apiKey) {
      const k = KEYS[which];
      throw new AiError(`${k.name} is not in .env.local yet. Get a key at ${k.url}.`);
    }
    const req: Request = { system: "Answer in one short sentence.", messages: [{ role: "user", content: "Say hello to an English learner." }], maxTokens: 200 };
    const answer = which === "openai" ? await callOpenAI(apiKey, req) : await callGroq(apiKey, req);
    await logUsage(ctx, `check.${which}`, answer.model, { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens });
    return { model: answer.model, answer: answer.text };
  } catch (err) {
    throw friendly(err);
  }
}

/** For server actions: run an AI task and return { ok, data } or { ok: false, error } (never throws). */
export async function aiAction<T>(fn: () => Promise<T>): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: friendly(err).message };
  }
}
