"use client";

import { BookA, Bot, Loader2, Mic, MessageSquareText, ListChecks, ScrollText, Square, Volume2 } from "lucide-react";
import { useState } from "react";
import { explainSelection, lookupWord, saveWord, type WordInfo } from "@/app/(app)/reader/actions";
import { quizWatch, summarizeWatch } from "@/app/(app)/reader/watch/actions";
import { QuizView } from "@/components/quiz-view";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { transcribeRecording, useRecorder } from "@/components/voice/use-recorder";
import type { QuizQuestion } from "@/lib/quiz";
import { compareSpeech, type Comparison } from "@/lib/speak/compare";
import { speakText } from "@/lib/speech";
import type { WatchSummary } from "@/lib/watch/queries";
import { cn } from "@/lib/utils";

type Tool = "explain" | "words" | "speak" | "summary" | "quiz";

/** Words in a selection that can be looked up ("don't" stays one word). */
function wordsIn(text: string) {
  return [...new Set((text.match(/[A-Za-z][A-Za-z'’-]*/g) ?? []).map((w) => w.replace(/[’']s$/, "")).filter((w) => w.length > 1))].slice(0, 12);
}

/**
 * Learning tools for the transcript. Explain / Vocabulary / Speaking get ONLY the selected text
 * (and its sentence); Summary / Quiz use ONLY the saved transcript (on the server).
 * Every AI answer is marked "AI" so it is never mixed up with the original transcript.
 */
export function WatchTools(props: {
  selection: { text: string; sentence: string } | null;
  savedId: string | null;
  initialSummary: WatchSummary | null;
  initialQuiz: QuizQuestion[] | null;
  onSaveFirst: () => void;
}) {
  const [tool, setTool] = useState<Tool>("explain");
  const sel = props.selection;

  return (
    <section aria-label="Learning tools" className="space-y-3 rounded-card bg-card p-4 shadow-soft ring-1 ring-border">
      <h2 className="text-lg font-bold">Learning tools</h2>
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:px-0" role="tablist">
        <Chip selected={tool === "explain"} onClick={() => setTool("explain")} icon={<MessageSquareText />} role="tab" aria-selected={tool === "explain"}>
          Explain simply
        </Chip>
        <Chip selected={tool === "words"} onClick={() => setTool("words")} icon={<BookA />} role="tab" aria-selected={tool === "words"}>
          Vocabulary
        </Chip>
        <Chip selected={tool === "speak"} onClick={() => setTool("speak")} icon={<Mic />} role="tab" aria-selected={tool === "speak"}>
          Practise speaking
        </Chip>
        <Chip selected={tool === "summary"} onClick={() => setTool("summary")} icon={<ScrollText />} role="tab" aria-selected={tool === "summary"}>
          Summary
        </Chip>
        <Chip selected={tool === "quiz"} onClick={() => setTool("quiz")} icon={<ListChecks />} role="tab" aria-selected={tool === "quiz"}>
          Quiz
        </Chip>
      </div>

      {(tool === "explain" || tool === "words" || tool === "speak") &&
        (sel ? (
          <blockquote className="rounded-xl border-l-4 border-primary bg-muted/50 px-3 py-2 text-base">
            <span className="block text-xs font-semibold text-muted-foreground">From the transcript</span>“{sel.text}”
          </blockquote>
        ) : (
          <p className="text-base text-muted-foreground">Tap a line or select some words in the transcript first.</p>
        ))}

      {tool === "explain" && sel && <ExplainTool key={sel.text} text={sel.text} />}
      {tool === "words" && sel && <WordsTool key={sel.text} text={sel.text} sentence={sel.sentence} />}
      {tool === "speak" && sel && <SpeakTool key={sel.text} text={sel.text} />}
      {tool === "summary" && <SummaryTool savedId={props.savedId} initial={props.initialSummary} onSaveFirst={props.onSaveFirst} />}
      {tool === "quiz" && <QuizTool savedId={props.savedId} initial={props.initialQuiz} onSaveFirst={props.onSaveFirst} />}
    </section>
  );
}

function AiBox({ children, label = "AI explanation" }: { children: React.ReactNode; label?: string }) {
  return (
    <div className="space-y-2 rounded-xl bg-primary-soft/60 p-3 text-base" data-ai="true">
      <p className="flex items-center gap-1 text-xs font-semibold text-primary">
        <Bot className="size-4" aria-hidden /> {label} — made by AI, not part of the transcript
      </p>
      {children}
    </div>
  );
}

function ExplainTool({ text }: { text: string }) {
  const [state, setState] = useState<{ busy: boolean; answer?: string; error?: string }>({ busy: false });
  async function run() {
    setState({ busy: true });
    const res = await explainSelection("explain", text);
    setState(res.ok ? { busy: false, answer: res.data } : { busy: false, error: res.error });
  }
  return (
    <div className="space-y-2">
      <Button onClick={() => void run()} disabled={state.busy}>
        {state.busy && <Loader2 className="animate-spin" />} Explain in simple English
      </Button>
      {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      {state.answer && (
        <AiBox>
          <p className="whitespace-pre-line">{state.answer}</p>
        </AiBox>
      )}
    </div>
  );
}

function WordsTool({ text, sentence }: { text: string; sentence: string }) {
  const words = wordsIn(text);
  const [word, setWord] = useState<string | null>(null);
  const [info, setInfo] = useState<WordInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  async function look(w: string) {
    setWord(w);
    setInfo(null);
    setError(null);
    setSaved(null);
    setBusy(true);
    const res = await lookupWord(w, sentence.slice(0, 600)); // only this word and its sentence
    setBusy(false);
    if (res.ok) setInfo(res.data);
    else setError(res.error);
  }
  async function save() {
    if (!info) return;
    const res = await saveWord({ word: info.base_form || word!, meaning: info.meaning_here, example: info.example, phonetic: info.phonetic, hindi: info.hindi, sentence, bookId: null });
    setSaved(res.ok ? (res.already ? "Already in your words" : "Saved to your words ✓") : res.error);
  }

  if (words.length === 0) return <p className="text-base text-muted-foreground">No English words in this selection.</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" aria-label="Pick a word">
        {words.map((w) => (
          <Chip key={w} selected={w === word} onClick={() => void look(w)} disabled={busy}>
            {w}
          </Chip>
        ))}
      </div>
      {busy && (
        <p className="flex items-center gap-2 text-base text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Looking it up…
        </p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {info && (
        <AiBox label="Word help">
          <p>
            <strong className="text-lg">{info.base_form || word}</strong> <span className="text-muted-foreground">({info.part_of_speech}) · {info.phonetic}</span>
          </p>
          <p>{info.meaning_here}</p>
          {info.example && <p className="italic">“{info.example}”</p>}
          {info.note && <p className="text-sm text-muted-foreground">{info.note}</p>}
          {info.hindi && <p className="text-sm">{info.hindi}</p>}
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => speakText(info.base_form || word!)}>
              <Volume2 /> Listen
            </Button>
            <Button size="sm" onClick={() => void save()}>
              Save word
            </Button>
            {saved && <span className="self-center text-sm">{saved}</span>}
          </div>
        </AiBox>
      )}
    </div>
  );
}

/** Read the selected sentence aloud → speech-to-text (never given the sentence) → word-by-word feedback. */
function SpeakTool({ text }: { text: string }) {
  const target = text.slice(0, 300);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ heard: string; cmp: Comparison } | null>(null);
  const recorder = useRecorder({ maxSeconds: 30, onAutoStop: (rec) => rec && void check(rec) });

  async function check(rec: { blob: Blob; seconds: number }) {
    setBusy(true);
    setError(null);
    try {
      const heard = await transcribeRecording(rec, "watch.speak");
      setResult({ heard, cmp: compareSpeech(target, heard) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "We could not hear the recording. Please try again.");
    }
    setBusy(false);
  }
  async function toggle() {
    if (recorder.recording) {
      const rec = await recorder.stop();
      if (rec) await check(rec);
    } else {
      setResult(null);
      await recorder.start();
    }
  }

  if (target.split(/\s+/).length < 2) return <p className="text-base text-muted-foreground">Select a whole sentence to practise saying it.</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => speakText(target, 0.9)}>
          <Volume2 /> Listen first
        </Button>
        <Button onClick={() => void toggle()} disabled={busy} variant={recorder.recording ? "destructive" : "default"}>
          {busy ? <Loader2 className="animate-spin" /> : recorder.recording ? <Square /> : <Mic />}
          {recorder.recording ? `Stop (${recorder.seconds}s)` : busy ? "Checking…" : "Record myself"}
        </Button>
      </div>
      {(error || recorder.error) && <p role="alert" className="text-sm text-destructive">{error ?? recorder.error}</p>}
      {result && (
        <div className="space-y-2 rounded-xl bg-muted/50 p-3">
          <p className="text-base">
            {result.cmp.words.map((w, i) => (
              <span
                key={i}
                className={cn("mr-1 rounded px-0.5", w.status === "ok" ? "text-success" : w.status === "almost" ? "bg-warm-soft" : "bg-destructive-soft text-destructive")}
                title={w.heard ? `We heard: ${w.heard}` : w.status === "missed" ? "Missed" : undefined}
              >
                {w.text}
              </span>
            ))}
          </p>
          <p className="text-sm text-muted-foreground">
            {result.cmp.score}% of the words matched. We heard: “{result.heard}”. This is practice feedback, not an exact accent score.
          </p>
        </div>
      )}
    </div>
  );
}

function SaveFirst({ onSaveFirst, what }: { onSaveFirst: () => void; what: string }) {
  return (
    <div className="space-y-2">
      <p className="text-base text-muted-foreground">Save this video to your history first. Then we can make a {what} from its transcript.</p>
      <Button variant="secondary" onClick={onSaveFirst}>
        Save to history
      </Button>
    </div>
  );
}

function SummaryTool({ savedId, initial, onSaveFirst }: { savedId: string | null; initial: WatchSummary | null; onSaveFirst: () => void }) {
  const [summary, setSummary] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!savedId) return <SaveFirst onSaveFirst={onSaveFirst} what="summary" />;
  async function run(refresh: boolean) {
    setBusy(true);
    setError(null);
    const res = await summarizeWatch(savedId!, refresh);
    setBusy(false);
    if (res.ok) setSummary(res.summary);
    else setError(res.error);
  }
  return (
    <div className="space-y-2">
      {!summary && (
        <Button onClick={() => void run(false)} disabled={busy}>
          {busy && <Loader2 className="animate-spin" />} Summarise the transcript
        </Button>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {summary && (
        <AiBox label="AI summary of the transcript">
          <p>{summary.summary}</p>
          {summary.key_points.length > 0 && (
            <ul className="list-disc pl-5">
              {summary.key_points.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {(summary.note || summary.cut) && (
            <p className="text-sm text-muted-foreground">{summary.cut ? "Made from the first part of a long transcript. " : ""}{summary.note}</p>
          )}
          <Button size="sm" variant="ghost" onClick={() => void run(true)} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} Make a new summary
          </Button>
        </AiBox>
      )}
    </div>
  );
}

function QuizTool({ savedId, initial, onSaveFirst }: { savedId: string | null; initial: QuizQuestion[] | null; onSaveFirst: () => void }) {
  const [questions, setQuestions] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!savedId) return <SaveFirst onSaveFirst={onSaveFirst} what="quiz" />;
  async function run(refresh: boolean) {
    setBusy(true);
    setError(null);
    const res = await quizWatch(savedId!, refresh);
    setBusy(false);
    if (res.ok) setQuestions(res.questions);
    else setError(res.error);
  }
  return (
    <div className="space-y-3">
      {!questions?.length && (
        <Button onClick={() => void run(false)} disabled={busy}>
          {busy && <Loader2 className="animate-spin" />} Make a quiz from the transcript
        </Button>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {questions?.length ? (
        <AiBox label="AI quiz from the transcript">
          <QuizView key={questions.map((q) => q.question).join("|")} questions={questions} />
          <Button size="sm" variant="ghost" onClick={() => void run(true)} disabled={busy}>
            {busy && <Loader2 className="animate-spin" />} New questions
          </Button>
        </AiBox>
      ) : null}
    </div>
  );
}
