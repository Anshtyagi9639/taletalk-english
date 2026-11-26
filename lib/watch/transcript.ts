/**
 * Transcripts for "Watch & Read": read TXT / VTT / SRT, make clean paragraphs, times, limits.
 * Shared by the browser (preview) and the server (it parses again before saving — never trust the browser).
 * No network calls, no AI here: the text is always the original transcript, never invented.
 */

/** One caption line. `s`/`e` = start/end in seconds (null when the text has no times). `sp` = speaker. */
export type Cue = { s: number | null; e: number | null; t: string; sp?: string; /** a new paragraph starts here (plain text) */ pb?: boolean };
export type TranscriptFormat = "vtt" | "srt" | "txt";
export type Transcript = { format: TranscriptFormat; cues: Cue[]; timed: boolean; chars: number };
export type Paragraph = { start: number | null; speaker?: string; cues: number[] };

/** Biggest transcript we accept (about 30,000-40,000 words — a 3-4 hour video). */
export const MAX_TRANSCRIPT_CHARS = 250_000;
/** Biggest pasted text / file (VTT files have a lot of time codes, so they may be bigger). */
export const MAX_RAW_CHARS = 1_000_000;
export const MAX_CUES = 12_000;
/** Text sent to the AI for a summary or quiz (the start of the transcript if it is longer). */
export const MAX_AI_CHARS = 40_000;

/** A problem with the transcript; `message` is safe to show. */
export class TranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptError";
  }
}

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------

/** "01:02:03.500", "1:02:03,5", "02:03", "2:03" → seconds. null if not a time. */
export function parseTimestamp(input: string): number | null {
  const m = String(input).trim().match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const [, h, mm, ss, frac] = m;
  if (Number(ss) > 59 || (h !== undefined && Number(mm) > 59)) return null;
  const ms = frac ? Number(frac.padEnd(3, "0")) / 1000 : 0;
  return Number(h ?? 0) * 3600 + Number(mm) * 60 + Number(ss) + ms;
}

/** 65 → "1:05", 3723 → "1:02:03". */
export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&nbsp;": " ", "&quot;": '"', "&#39;": "'", "&apos;": "'" };

function cleanText(t: string) {
  return t
    .replace(/<[^>]*>/g, "") // <c>, <i>, <00:00:01.000> timing tags
    .replace(/&(amp|lt|gt|nbsp|quot|#39|apos);/g, (e) => ENTITIES[e] ?? e)
    .replace(/\{\\[^}]*\}/g, "") // {\an8} SRT position tags
    .replace(/\s+/g, " ")
    .trim();
}

/** "SAM: Hello" / "- Sam: Hello" → speaker + text (only short, name-like labels). */
function splitSpeaker(text: string): { sp?: string; t: string } {
  const m = text.match(/^-?\s*([A-Z][A-Za-z0-9.'’ -]{0,28}):\s+(.+)$/);
  if (m && m[1].split(/\s+/).length <= 3 && !/^(https?|note|warning)$/i.test(m[1])) return { sp: m[1].trim(), t: m[2] };
  return { t: text };
}

/** Time line of a VTT or SRT cue → [start, end], or null. */
function timeLine(line: string): [number, number] | null {
  const m = line.match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
  if (!m) return null;
  const a = parseTimestamp(m[1]);
  const b = parseTimestamp(m[2]);
  return a === null || b === null ? null : [a, b];
}

/** VTT and SRT: blocks separated by empty lines, each with a "start --> end" line. */
function parseCueBlocks(text: string, vtt: boolean): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue; // WEBVTT header, NOTE, STYLE, REGION, or garbage
    const times = timeLine(lines[at]);
    if (!times) continue;
    let raw = lines.slice(at + 1).join(" ");
    let sp: string | undefined;
    if (vtt) {
      const v = raw.match(/<v(?:\.[^ >]*)?\s+([^>]+)>/); // <v Speaker Name>
      if (v) sp = v[1].trim().slice(0, 40);
    }
    raw = cleanText(raw);
    if (!raw) continue;
    const split = sp ? { sp, t: raw } : splitSpeaker(raw);
    cues.push({ s: times[0], e: times[1], t: split.t, ...(split.sp ? { sp: split.sp } : {}) });
  }
  return dedupeRolling(cues);
}

/**
 * YouTube auto-captions repeat text: "hello there" → "hello there how are" → "how are you".
 * Keep only the new words of each line.
 */
function dedupeRolling(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  let lastFull = ""; // the previous caption as it was in the file (before we cut the repeat)
  for (const c of cues) {
    const prev = out.at(-1);
    if (prev && (c.t === lastFull || c.t === prev.t)) {
      prev.e = c.e ?? prev.e;
      continue;
    }
    if (prev && lastFull && c.t.startsWith(`${lastFull} `) && c.sp === prev.sp) {
      const rest = c.t.slice(lastFull.length).trim();
      lastFull = c.t;
      if (rest) out.push({ ...c, t: rest });
      continue;
    }
    lastFull = c.t;
    out.push({ ...c });
  }
  return out;
}

/**
 * Plain text. Times are understood when lines look like
 * "0:12 text", "[0:12] text", "(00:12) text", or YouTube's "Show transcript" copy (a time line, then the text).
 */
function parseTxt(text: string): Cue[] {
  const lines = text.split("\n").map((l) => l.trim());
  const timedLines = lines.filter((l) => /^[[(]?\d{1,2}(:\d{2}){1,2}[\])]?(\s|$)/.test(l)).length;
  const nonEmpty = lines.filter(Boolean).length;
  const cues: Cue[] = [];

  if (timedLines >= 2 && timedLines >= nonEmpty * 0.25) {
    let pendingTime: number | null = null;
    for (const line of lines) {
      if (!line) continue;
      const m = line.match(/^[[(]?(\d{1,2}(?::\d{2}){1,2})[\])]?\s*(.*)$/);
      const time = m ? parseTimestamp(m[1]) : null;
      if (m && time !== null) {
        if (m[2]) cues.push({ s: time, e: null, ...splitSpeaker(cleanText(m[2])) });
        else pendingTime = time; // the text is on the next line
      } else if (pendingTime !== null) {
        cues.push({ s: pendingTime, e: null, ...splitSpeaker(cleanText(line)) });
        pendingTime = null;
      } else if (cues.length) {
        cues[cues.length - 1].t += ` ${cleanText(line)}`; // a long line that wrapped
      } else {
        cues.push({ s: null, e: null, ...splitSpeaker(cleanText(line)) });
      }
    }
    // end time = next start
    for (let i = 0; i < cues.length - 1; i++) if (cues[i].s !== null && cues[i + 1].s !== null) cues[i].e = cues[i + 1].s;
    return cues.filter((c) => c.t);
  }

  // No times: each block of text (separated by an empty line) starts a new paragraph (`pb`);
  // a line with a speaker label ("Anna: …") starts a new cue. Long blocks are split later by toParagraphs().
  for (const block of text.split(/\n{2,}/)) {
    let first = true;
    let cur: Cue | null = null;
    for (const l of block.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const s = splitSpeaker(cleanText(l));
      if (!s.t) continue;
      if (!cur || s.sp) {
        cur = { s: null, e: null, ...s, ...(first && cues.length ? { pb: true } : {}) };
        cues.push(cur);
        first = false;
      } else cur.t += ` ${s.t}`;
    }
  }
  return cues.flatMap(splitSentences);
}

/** A long plain-text cue → one cue per sentence (so paragraphs can be made and sentences selected). */
function splitSentences(c: Cue): Cue[] {
  const parts = c.t.match(/[^.!?…]+(?:[.!?…]+["')]]?|$)/g)?.map((x) => x.trim()).filter(Boolean) ?? [c.t];
  if (parts.length <= 1) return [c];
  return parts.map((t, i) => ({ s: null, e: null, t, ...(i === 0 && c.sp ? { sp: c.sp } : {}), ...(i === 0 && c.pb ? { pb: true } : {}) }));
}

/** Reads a transcript. `fileName` helps choose the format. Throws TranscriptError with a clear message. */
export function parseTranscript(raw: string, fileName = ""): Transcript {
  if (typeof raw !== "string") throw new TranscriptError("This transcript could not be read.");
  if (raw.length > MAX_RAW_CHARS) throw new TranscriptError("This transcript is too long (max about 35,000 words).");
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim();
  if (!text) throw new TranscriptError("The transcript is empty. Paste some text or choose a file.");

  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  const looksVtt = /^WEBVTT/.test(text) || ext === "vtt";
  const looksSrt = !looksVtt && (ext === "srt" || /^\d+\s*\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/m.test(text));
  const format: TranscriptFormat = looksVtt ? "vtt" : looksSrt ? "srt" : "txt";

  const cues = format === "txt" ? parseTxt(text) : parseCueBlocks(text, format === "vtt");
  if ((format === "vtt" || format === "srt") && cues.length === 0) {
    throw new TranscriptError(`We could not find any captions in this ${format.toUpperCase()} file. Is it a real ${format.toUpperCase()} file?`);
  }
  const chars = cues.reduce((n, c) => n + c.t.length, 0);
  if (chars === 0 || cues.length === 0) throw new TranscriptError("We could not find any text in this transcript.");
  if (chars < 20) throw new TranscriptError("This transcript is very short. Please paste the whole transcript.");
  if (chars > MAX_TRANSCRIPT_CHARS) throw new TranscriptError("This transcript is too long (max about 35,000 words).");
  if (cues.length > MAX_CUES) throw new TranscriptError("This transcript has too many lines. Please use a shorter one.");
  const timed = cues.filter((c) => c.s !== null).length >= cues.length * 0.8;
  return { format, cues, timed, chars };
}

// ---------------------------------------------------------------------------
// Paragraphs (never one big block)
// ---------------------------------------------------------------------------

const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
const endsSentence = (t: string) => /[.!?…]["')\]]?$/.test(t);

/**
 * Groups cues into readable paragraphs: a new paragraph when the speaker changes, after a pause
 * (≥ 2.5 s), after a sentence when the paragraph is long (≥ 60 words), or always at 110 words.
 * Plain text keeps its own empty-line breaks.
 */
export function toParagraphs(cues: Cue[]): Paragraph[] {
  const out: Paragraph[] = [];
  let cur: Paragraph | null = null;
  let count = 0;
  cues.forEach((c, i) => {
    const prev = cues[i - 1];
    const pause = prev && c.s !== null && prev.e !== null ? c.s - prev.e : 0;
    const prevEnds = prev ? endsSentence(prev.t) : false;
    const newPara =
      !cur ||
      c.pb === true ||
      (c.sp !== undefined && c.sp !== cur.speaker) ||
      pause >= 2.5 ||
      (count >= 60 && prevEnds) ||
      count >= 110;
    if (newPara) {
      cur = { start: c.s, ...(c.sp ? { speaker: c.sp } : {}), cues: [] };
      out.push(cur);
      count = 0;
    }
    cur!.cues.push(i);
    count += words(c.t);
  });
  return out;
}

/** The index of the cue that is spoken at `time` (the last one that started), or -1. */
export function activeCue(cues: Cue[], time: number): number {
  let lo = 0;
  let hi = cues.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = cues[mid].s;
    if (s === null) return -1;
    if (s <= time + 0.15) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Clean text for Copy / Download (paragraphs, optional times and speakers). */
export function transcriptToText(cues: Cue[], withTimes: boolean): string {
  return toParagraphs(cues)
    .map((p) => {
      const head = [withTimes && p.start !== null ? `[${formatTime(p.start)}]` : "", p.speaker ? `${p.speaker}:` : ""].filter(Boolean).join(" ");
      const body = p.cues.map((i) => cues[i].t).join(" ");
      return head ? `${head} ${body}` : body;
    })
    .join("\n\n");
}

/** The transcript as plain text for the AI: only the original words, cut at `max` characters. */
export function transcriptForAi(cues: Cue[], max = MAX_AI_CHARS): { text: string; cut: boolean } {
  const full = transcriptToText(cues, false);
  return full.length > max ? { text: full.slice(0, max), cut: true } : { text: full, cut: false };
}
