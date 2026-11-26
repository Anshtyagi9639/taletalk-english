"use client";

import { Check, Copy, Download, Search } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { activeCue, formatTime, toParagraphs, transcriptToText, type Cue } from "@/lib/watch/transcript";
import { cn } from "@/lib/utils";

export type TextSize = "s" | "m" | "l";
type Spacing = "normal" | "relaxed";
type Prefs = { size: TextSize; spacing: Spacing; times: boolean; follow: boolean };

const DEFAULT: Prefs = { size: "m", spacing: "relaxed", times: true, follow: true };
const KEY = "taletalk.watch.prefs";
const EVENT = "taletalk-watch-prefs";
export const SIZE_CLASS: Record<TextSize, string> = { s: "text-base", m: "text-lg", l: "text-[1.375rem]" };
const SPACING_CLASS: Record<Spacing, string> = { normal: "leading-7", relaxed: "leading-9" };

/** Reading settings for transcripts, remembered in this browser only. */
function usePrefs(): [Prefs, (p: Partial<Prefs>) => void] {
  const read = () => {
    try {
      return localStorage.getItem(KEY) ?? "";
    } catch {
      return "";
    }
  };
  const raw = useSyncExternalStore(
    (cb) => {
      window.addEventListener(EVENT, cb);
      window.addEventListener("storage", cb);
      return () => {
        window.removeEventListener(EVENT, cb);
        window.removeEventListener("storage", cb);
      };
    },
    read,
    () => "",
  );
  const prefs = useMemo<Prefs>(() => {
    try {
      return { ...DEFAULT, ...(raw ? (JSON.parse(raw) as Partial<Prefs>) : {}) };
    } catch {
      return DEFAULT;
    }
  }, [raw]);
  const set = (p: Partial<Prefs>) => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ ...prefs, ...p }));
    } catch {
      // storage blocked: lasts until reload
    }
    window.dispatchEvent(new Event(EVENT));
  };
  return [prefs, set];
}

/** "coffee" → parts with the matches marked (case-insensitive, literal text). */
function highlight(text: string, q: string) {
  if (!q) return text;
  const lower = text.toLowerCase();
  const out: React.ReactNode[] = [];
  let i = 0;
  let at = lower.indexOf(q);
  while (at >= 0) {
    out.push(text.slice(i, at), <mark key={at} className="rounded bg-warm-soft px-0.5 text-foreground">{text.slice(at, at + q.length)}</mark>);
    i = at + q.length;
    at = lower.indexOf(q, i);
  }
  out.push(text.slice(i));
  return out;
}

export function TranscriptView(props: {
  cues: Cue[];
  timed: boolean;
  time: number;
  /** false = the player is not ready / not allowed (times are shown but cannot jump). */
  canSeek: boolean;
  onSeek: (seconds: number) => void;
  /** A tapped line or selected text, for the learning tools. */
  onPick: (text: string, sentence: string) => void;
  fileTitle: string;
}) {
  const { cues, timed } = props;
  const [prefs, setPrefs] = usePrefs();
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const paragraphs = useMemo(() => toParagraphs(cues), [cues]);
  const active = timed ? activeCue(cues, props.time) : -1;
  const q = query.trim().toLowerCase();
  const matches = useMemo(() => (q.length >= 2 ? cues.reduce((n, c) => n + (c.t.toLowerCase().includes(q) ? 1 : 0), 0) : 0), [cues, q]);

  // Follow along: keep the spoken line in view (only inside the transcript box).
  useEffect(() => {
    if (!prefs.follow || active < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cue="${active}"]`);
    const box = listRef.current;
    if (!el || !box) return;
    const top = el.offsetTop - box.offsetTop;
    if (top < box.scrollTop + 40 || top > box.scrollTop + box.clientHeight - 80) box.scrollTo({ top: top - 80, behavior: "smooth" });
  }, [active, prefs.follow]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(transcriptToText(cues, prefs.times && timed));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  function download() {
    const blob = new Blob([transcriptToText(cues, prefs.times && timed)], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${props.fileTitle.replace(/[^\w -]+/g, "").trim().slice(0, 60) || "transcript"}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** Selected text inside the transcript → learning tools. */
  function onSelectionEnd() {
    const sel = window.getSelection();
    const text = sel?.toString().replace(/\s+/g, " ").trim() ?? "";
    if (!text || !sel?.anchorNode || !listRef.current?.contains(sel.anchorNode)) return;
    const cueEl = (sel.anchorNode.parentElement as HTMLElement | null)?.closest<HTMLElement>("[data-cue]");
    const sentence = cueEl ? cues[Number(cueEl.dataset.cue)]?.t ?? text : text;
    props.onPick(text.slice(0, 800), sentence);
  }

  function onCue(i: number) {
    if (window.getSelection()?.toString().trim()) return; // selecting text, not tapping
    props.onPick(cues[i].t, cues[i].t);
    const s = cues[i].s;
    if (timed && props.canSeek && s !== null) props.onSeek(s);
  }

  return (
    <section aria-label="Transcript" className="rounded-card bg-card shadow-soft ring-1 ring-border">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <label className="relative min-w-40 flex-1">
          <span className="sr-only">Search in the transcript</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search in the transcript"
            className="h-10 w-full rounded-xl border bg-background pr-3 pl-9 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          />
        </label>
        {q.length >= 2 && (
          <span className="text-sm text-muted-foreground" role="status">
            {matches} {matches === 1 ? "line" : "lines"}
          </span>
        )}
        <div className="flex items-center gap-1" role="group" aria-label="Text size">
          {(["s", "m", "l"] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setPrefs({ size: s })}
              aria-pressed={prefs.size === s}
              aria-label={`Text size ${s === "s" ? "small" : s === "m" ? "medium" : "large"}`}
              className={cn("flex size-10 items-center justify-center rounded-lg border font-bold", prefs.size === s ? "border-primary bg-primary-soft" : "hover:bg-muted")}
            >
              <span className={s === "s" ? "text-sm" : s === "m" ? "text-base" : "text-xl"}>A</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setPrefs({ spacing: prefs.spacing === "relaxed" ? "normal" : "relaxed" })}
          aria-pressed={prefs.spacing === "relaxed"}
          className="h-10 rounded-lg border px-3 text-sm font-semibold hover:bg-muted"
        >
          {prefs.spacing === "relaxed" ? "Wide lines" : "Normal lines"}
        </button>
        {timed && (
          <>
            <button type="button" onClick={() => setPrefs({ times: !prefs.times })} aria-pressed={prefs.times} className="h-10 rounded-lg border px-3 text-sm font-semibold hover:bg-muted">
              {prefs.times ? "Times on" : "Times off"}
            </button>
            <button type="button" onClick={() => setPrefs({ follow: !prefs.follow })} aria-pressed={prefs.follow} className="h-10 rounded-lg border px-3 text-sm font-semibold hover:bg-muted">
              {prefs.follow ? "Follow along on" : "Follow along off"}
            </button>
          </>
        )}
        <button type="button" onClick={() => void copy()} className="flex h-10 items-center gap-1 rounded-lg border px-3 text-sm font-semibold hover:bg-muted">
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />} {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" onClick={download} className="flex h-10 items-center gap-1 rounded-lg border px-3 text-sm font-semibold hover:bg-muted">
          <Download className="size-4" /> TXT
        </button>
      </div>

      <div
        ref={listRef}
        data-testid="transcript"
        data-size={prefs.size}
        onMouseUp={onSelectionEnd}
        onTouchEnd={onSelectionEnd}
        className={cn("max-h-[65vh] space-y-5 overflow-y-auto p-4 font-reading sm:p-6", SIZE_CLASS[prefs.size], SPACING_CLASS[prefs.spacing])}
      >
        {paragraphs.map((p, pi) => (
          <p key={pi} className="text-pretty">
            {timed && prefs.times && p.start !== null && (
              <button
                type="button"
                onClick={() => props.canSeek && props.onSeek(p.start!)}
                disabled={!props.canSeek}
                aria-label={`Jump to ${formatTime(p.start)}`}
                className="mr-2 rounded-md bg-muted px-1.5 py-0.5 align-middle font-sans text-sm font-semibold text-muted-foreground tabular-nums hover:bg-primary-soft hover:text-primary disabled:hover:bg-muted"
              >
                {formatTime(p.start)}
              </button>
            )}
            {p.speaker && <strong className="mr-1 font-sans">{p.speaker}:</strong>}
            {p.cues.map((ci, k) => (
              <Fragment key={ci}>
                {k > 0 && " "}
                <span
                  data-cue={ci}
                  aria-current={ci === active ? "true" : undefined}
                  onClick={() => onCue(ci)}
                  className={cn("cursor-pointer rounded transition-colors", ci === active ? "bg-primary-soft text-foreground" : "hover:bg-muted/70")}
                >
                  {highlight(cues[ci].t, q.length >= 2 ? q : "")}
                </span>
              </Fragment>
            ))}
          </p>
        ))}
      </div>
      <p className="border-t px-4 py-2 text-xs text-muted-foreground">
        Original transcript{timed ? " · tap a line to jump there" : ""} · select words for the learning tools
      </p>
    </section>
  );
}
