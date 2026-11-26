"use client";

import {
  Clock,
  Copy,
  Keyboard,
  Lightbulb,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Send,
  Shuffle,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  WandSparkles,
  WifiOff,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import {
  changeFriendScenario,
  endFriendChat,
  helpMeReply,
  makeNatural,
  rateConfidence,
  sendFriendMessage,
  setFriendMode,
  startFriendChat,
  summarizeFriendChat,
  type ReplyOption,
} from "@/app/(app)/friend/actions";
import { useActiveMinutes } from "@/components/use-active-minutes";
import { useCanSpeak } from "@/components/voice/use-can-speak";
import { transcribeRecording, useRecorder } from "@/components/voice/use-recorder";
import { useSpeechRecognition } from "@/components/voice/use-speech-recognition";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { MicButton } from "@/components/ui/mic-button";
import { Sheet } from "@/components/ui/sheet";
import { findScenario, FRIEND_GROUPS, INTENTIONS, type FriendMessage, type FriendMode, type FriendSummary, type Intention } from "@/lib/friend";
import { speakSentence, stopSpeaking } from "@/lib/speech";
import { synthesize } from "@/lib/tts/engine";
import { cn } from "@/lib/utils";
import { BROWSER_VOICE } from "@/lib/voices";

/** What the voice conversation is doing right now (shown as one small status line). */
type Phase = "ready" | "listening" | "processing" | "thinking" | "speaking" | "paused";

const PHASE_TEXT: Record<Phase, string> = {
  ready: "Ready to talk",
  listening: "Listening…",
  processing: "Getting your words…",
  thinking: "Thinking…",
  speaking: "Speaking…",
  paused: "Paused",
};

/** Online / offline from the browser. */
function useOnline() {
  return useSyncExternalStore(
    (cb) => {
      window.addEventListener("online", cb);
      window.addEventListener("offline", cb);
      return () => {
        window.removeEventListener("online", cb);
        window.removeEventListener("offline", cb);
      };
    },
    () => navigator.onLine,
    () => true,
  );
}

export function FriendRoom(props: {
  id: string;
  scenario: string;
  mode: FriendMode;
  track: boolean;
  initialMessages: FriendMessage[];
  ended: boolean;
  initialSummary: FriendSummary | null;
  initialConfidence: number | null;
  startVoice: boolean;
  voice: string;
  speed: number;
}) {
  const { id, voice, speed, track } = props;
  const router = useRouter();
  const [messages, setMessages] = useState(props.initialMessages);
  const [scenarioId, setScenarioId] = useState(props.scenario);
  const [mode, setMode] = useState<FriendMode>(props.mode);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("ready");
  const [voiceOn, setVoiceOn] = useState(false);
  const [muted, setMuted] = useState(false);
  const [ended, setEnded] = useState(props.ended);
  const [summary, setSummary] = useState<FriendSummary | null>(props.initialSummary);
  const [confidence, setConfidence] = useState<number | null>(props.initialConfidence);
  const [busy, setBusy] = useState<null | "summary" | "natural" | "scenario" | "new">(null);
  const [natural, setNatural] = useState<{ natural: string; why: string } | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [scenarioOpen, setScenarioOpen] = useState(false);
  const [timerStart, setTimerStart] = useState<number | null>(null);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const online = useOnline();
  const speakable = useCanSpeak();
  const scenario = findScenario(scenarioId);
  const partner = scenario?.partner ?? "Sam";

  // Refs: the voice loop runs in callbacks (audio "ended", speech "done"), so it reads the newest values here.
  const voiceOnRef = useRef(false);
  const pausedRef = useRef(false);
  const mutedRef = useRef(false);
  const naturalVoice = useRef(voice !== BROWSER_VOICE);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stopBrowserVoice = useRef<() => void>(() => {});
  const bottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useActiveMinutes("friend", track);

  // Keep the newest message in view.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, phase]);

  // ---------------------------------------------------------------------------
  // Speaking (natural Kokoro voice made in the browser, or the free device voice)
  // ---------------------------------------------------------------------------

  const stopVoiceOutput = useCallback(() => {
    stopBrowserVoice.current();
    stopSpeaking();
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.pause();
    }
  }, []);

  /** Reads text aloud; `onDone` runs when it finished normally (not when stopped). */
  const speak = useCallback(
    async (text: string, onDone?: () => void) => {
      stopVoiceOutput();
      setPhase("speaking");
      const finish = () => onDone?.();
      if (naturalVoice.current) {
        try {
          const url = URL.createObjectURL(await synthesize(text, voice));
          audioRef.current ??= new Audio();
          const audio = audioRef.current;
          audio.src = url;
          audio.playbackRate = speed;
          audio.onended = () => {
            URL.revokeObjectURL(url);
            finish();
          };
          await audio.play();
          return;
        } catch (err) {
          console.error("Kokoro voice failed:", err);
          naturalVoice.current = false;
          setVoiceNote("The natural voice is not available on this device, so we use the device voice.");
        }
      }
      if (!speakable) {
        finish();
        return;
      }
      stopBrowserVoice.current = speakSentence(text, speed, finish, () => {
        setVoiceNote("This browser could not speak. You can still read the replies.");
        finish();
      });
    },
    [speakable, speed, stopVoiceOutput, voice],
  );

  // ---------------------------------------------------------------------------
  // Listening (live browser speech, or recording + Whisper)
  // ---------------------------------------------------------------------------

  const sendRef = useRef<(text: string, voice: boolean) => Promise<void>>(async () => {});
  const live = useSpeechRecognition((text) => void sendRef.current(text, true), { continuous: false });
  const recorder = useRecorder({ maxSeconds: 60, onAutoStop: (rec) => rec && void handleRecording(rec) });
  const listening = live.listening || recorder.recording;

  async function handleRecording(rec: { blob: Blob; seconds: number }) {
    setPhase("processing");
    try {
      const text = await transcribeRecording(rec, "friend.voice");
      await sendRef.current(text, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "We could not understand the recording. Please try again or type.");
      setPhase("ready");
    }
  }

  const listen = useCallback(async () => {
    if (!navigator.onLine) {
      setError("You are offline. Voice needs the internet — please type, or try again when you are back online.");
      setPhase("ready");
      return;
    }
    stopVoiceOutput();
    setError(null);
    setPhase("listening");
    if (live.supported) live.start();
    else await recorder.start();
  }, [live, recorder, stopVoiceOutput]);

  // Live speech ended with no words (silence, or the microphone was blocked): back to "ready".
  useEffect(() => {
    if (!live.listening && phase === "listening" && !recorder.recording && live.supported) {
      const t = setTimeout(() => setPhase((p) => (p === "listening" ? "ready" : p)), 300);
      return () => clearTimeout(t);
    }
  }, [live.listening, live.supported, phase, recorder.recording]);

  // A microphone problem stops voice mode (text still works).
  const micError = live.error ?? recorder.error;
  useEffect(() => {
    if (micError && /allow|microphone|connected/i.test(micError)) {
      voiceOnRef.current = false;
      const t = setTimeout(() => setVoiceOn(false), 0);
      return () => clearTimeout(t);
    }
  }, [micError]);

  /** After the partner's reply: speak it (voice mode), then listen again. */
  const afterReply = useCallback(
    (text: string) => {
      if (!voiceOnRef.current) {
        setPhase("ready");
        return;
      }
      const next = () => {
        if (voiceOnRef.current && !pausedRef.current) void listen();
        else setPhase(pausedRef.current ? "paused" : "ready");
      };
      if (mutedRef.current) next();
      else void speak(text, next);
    },
    [listen, speak],
  );

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  async function send(text: string, spoken: boolean) {
    const t = text.trim();
    if (!t || phase === "thinking") return;
    if (!navigator.onLine) {
      setError("You are offline. Your message is kept — send it when you are back online.");
      if (!spoken) setInput(t);
      return;
    }
    setPhase("thinking");
    setError(null);
    setNatural(null);
    const pending: FriendMessage = { role: "user", text: t, voice: spoken, at: new Date().toISOString() };
    setMessages((m) => [...m, pending]);
    setInput("");
    const res = await sendFriendMessage(id, t, spoken);
    if (!res.ok) {
      setMessages((m) => m.filter((x) => x !== pending));
      setInput(t); // keep my words, so I can retry
      setError(res.error);
      setPhase("ready");
      return;
    }
    setMessages((m) => [...m.filter((x) => x !== pending), res.user, res.reply]);
    afterReply(res.reply.text);
  }
  useEffect(() => {
    sendRef.current = send;
  });

  // ---------------------------------------------------------------------------
  // Voice mode controls
  // ---------------------------------------------------------------------------

  function startVoiceMode() {
    voiceOnRef.current = true;
    pausedRef.current = false;
    setVoiceOn(true);
    void listen();
  }

  function stopVoiceMode() {
    voiceOnRef.current = false;
    pausedRef.current = false;
    setVoiceOn(false);
    stopVoiceOutput();
    if (live.listening) live.stop();
    if (recorder.recording) void recorder.stop();
    setPhase("ready");
  }

  async function micTap() {
    if (live.listening) {
      live.stop(); // the words are sent
      return;
    }
    if (recorder.recording) {
      const rec = await recorder.stop();
      if (rec) await handleRecording(rec);
      return;
    }
    if (!voiceOnRef.current) startVoiceMode();
    else void listen();
  }

  function togglePause() {
    if (pausedRef.current) {
      pausedRef.current = false;
      void listen();
    } else {
      pausedRef.current = true;
      stopVoiceOutput();
      if (live.listening) live.stop();
      if (recorder.recording) void recorder.stop();
      setPhase("paused");
    }
  }

  function stopTalkingNow() {
    stopVoiceOutput();
    setPhase(voiceOnRef.current && !pausedRef.current ? "ready" : pausedRef.current ? "paused" : "ready");
  }

  const lastReply = messages.filter((m) => m.role === "assistant").at(-1);

  // Start Talking (from the start page): read the opening line, then listen.
  useEffect(() => {
    if (!props.startVoice || ended) return;
    const first = props.initialMessages.at(-1);
    const t = setTimeout(() => {
      voiceOnRef.current = true;
      setVoiceOn(true);
      if (first?.role === "assistant") void speak(first.text, () => voiceOnRef.current && !pausedRef.current && void listen());
      else void listen();
      router.replace(`/friend/${id}`, { scroll: false }); // a reload should not start the microphone by itself
    }, 0);
    return () => clearTimeout(t);
    // only once, when the chat opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Stop the microphone and the voice when leaving the page.
  useEffect(() => () => stopVoiceOutput(), [stopVoiceOutput]);

  // ---------------------------------------------------------------------------
  // Helpers: natural English, scenario, mode, summary, new chat
  // ---------------------------------------------------------------------------

  async function onNatural() {
    setBusy("natural");
    setError(null);
    const res = await makeNatural(id, input);
    setBusy(null);
    if (res.ok) setNatural({ natural: res.natural, why: res.why });
    else setError(res.error);
  }

  async function onScenario(next: string) {
    setScenarioOpen(false);
    setBusy("scenario");
    setError(null);
    stopVoiceOutput();
    const res = await changeFriendScenario(id, next);
    setBusy(null);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setScenarioId(next);
    setMessages((m) => [...m, res.note, res.reply]);
    afterReply(res.reply.text);
  }

  async function onMode(next: FriendMode) {
    setMode(next);
    const res = await setFriendMode(id, next);
    if (!res.ok) {
      setMode(mode);
      setError("Could not change the mode. Please try again.");
    }
  }

  async function onSummary() {
    setBusy("summary");
    setError(null);
    const res = await summarizeFriendChat(id);
    setBusy(null);
    if (res.ok) setSummary(res.summary);
    else setError(res.error);
  }

  async function onEnd() {
    stopVoiceMode();
    const res = await endFriendChat(id);
    if (res.ok) setEnded(true);
    else setError("Could not end the chat. Please try again.");
  }

  async function onNew() {
    stopVoiceMode();
    setBusy("new");
    const res = await startFriendChat({ scenario: scenarioId, mode, track });
    if (res.ok) router.push(`/friend/${res.id}`);
    else {
      setBusy(null);
      setError(res.error);
    }
  }

  async function onRate(n: number) {
    setConfidence(n);
    await rateConfidence(id, n);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void send(input, false);
  }

  const working = phase === "thinking" || busy === "scenario";

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  return (
    <div className="space-y-4">
      <header className="space-y-3">
        <div className="flex items-center gap-3">
          <PartnerAvatar name={partner} />
          <div className="min-w-0 flex-1">
            <p className="text-sm text-muted-foreground">{partner} · AI practice partner</p>
            <h1 className="truncate text-xl font-bold">
              {scenario?.emoji} {scenario?.label ?? "Friendly chat"}
            </h1>
          </div>
          {timerStart !== null && <SessionTimer since={timerStart} />}
        </div>
        {!ended && (
          <div className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:px-0">
            <Chip selected={mode === "talk"} onClick={() => void onMode("talk")}>
              Just Talk
            </Chip>
            <Chip selected={mode === "coach"} onClick={() => void onMode("coach")}>
              Practise & Improve
            </Chip>
            <Chip onClick={() => setScenarioOpen(true)} icon={<Shuffle />} disabled={working}>
              Change scenario
            </Chip>
            <Chip onClick={() => void onSummary()} icon={busy === "summary" ? <Loader2 className="animate-spin" /> : <Sparkles />} disabled={busy !== null || !messages.some((m) => m.role === "user")}>
              Summary
            </Chip>
            <Chip selected={timerStart !== null} onClick={() => setTimerStart(timerStart === null ? Date.now() : null)} icon={<Clock />}>
              Timer
            </Chip>
            <Chip onClick={() => void onEnd()}>End</Chip>
          </div>
        )}
      </header>

      {!online && (
        <p role="status" className="flex items-center gap-2 rounded-xl bg-warm-soft p-3 text-base">
          <WifiOff className="size-5 shrink-0" /> You are offline. Your words stay here; send them when you are back.
        </p>
      )}
      {voiceNote && <p className="text-sm text-muted-foreground">{voiceNote}</p>}

      {/* Transcript */}
      <ol className="space-y-4 pt-1" aria-live="polite">
        {messages.map((m, i) => (
          <li key={`${i}-${m.at}`} className={cn("flex flex-col", m.role === "user" ? "items-end" : m.role === "note" ? "items-center" : "items-start")}>
            {m.role === "note" ? (
              <span className="rounded-full bg-muted px-3 py-1 text-sm text-muted-foreground">{m.text}</span>
            ) : m.role === "assistant" ? (
              <div className="flex max-w-[88%] items-end gap-2">
                <PartnerAvatar name={m.name ?? partner} size="sm" />
                <div className="rounded-2xl rounded-bl-md bg-card px-4 py-3 text-base shadow-soft ring-1 ring-border">{m.text}</div>
                <button
                  type="button"
                  onClick={() => void speak(m.text, () => setPhase("ready"))}
                  className="mb-1 flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label="Listen"
                >
                  <Volume2 className="size-5" />
                </button>
              </div>
            ) : (
              <>
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary px-4 py-3 text-base text-primary-foreground shadow-soft">
                  {m.voice && <Mic className="mr-1 inline size-4 opacity-75" aria-label="spoken" />}
                  {m.text}
                </div>
                {m.coach && <CoachBox coach={m.coach} />}
              </>
            )}
          </li>
        ))}
        {working && (
          <li className="flex items-end gap-2" aria-label={`${partner} is typing`}>
            <PartnerAvatar name={partner} size="sm" />
            <span className="flex gap-1 rounded-2xl rounded-bl-md bg-card px-4 py-4 shadow-soft ring-1 ring-border">
              {[0, 1, 2].map((d) => (
                <span key={d} className="size-2 animate-bounce rounded-full bg-muted-foreground/60 motion-reduce:animate-none" style={{ animationDelay: `${d * 150}ms` }} />
              ))}
            </span>
          </li>
        )}
      </ol>

      {error && (
        <p role="alert" className="rounded-xl bg-destructive-soft p-3 text-base text-destructive">
          {error}
        </p>
      )}
      {micError && <p className="text-sm text-destructive">{micError} You can type instead.</p>}

      {summary && <SummaryCard summary={summary} track={track} confidence={confidence} onRate={(n) => void onRate(n)} />}

      {ended ? (
        <div className="space-y-3 rounded-card bg-card p-4 text-center shadow-soft ring-1 ring-border">
          <p className="text-base font-semibold">This conversation has ended. Nice practice! 🎉</p>
          {!summary && messages.some((m) => m.role === "user") && (
            <Button variant="secondary" onClick={() => void onSummary()} disabled={busy !== null}>
              {busy === "summary" && <Loader2 className="animate-spin" />} Show a summary
            </Button>
          )}
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={() => void onNew()} disabled={busy !== null}>
              {busy === "new" && <Loader2 className="animate-spin" />} New conversation
            </Button>
            <Link href="/friend" className="inline-flex h-10 items-center rounded-xl border px-4 text-base font-medium hover:bg-muted/60">
              Change scenario
            </Link>
          </div>
        </div>
      ) : (
        <div className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-20 -mx-4 space-y-2 border-t bg-background/90 px-4 py-3 backdrop-blur-lg sm:-mx-6 sm:px-6 md:bottom-0 lg:-mx-10 lg:px-10">
          {natural && (
            <div className="space-y-2 rounded-xl bg-primary-soft p-3">
              <p className="text-base font-medium">{natural.natural}</p>
              {natural.why && <p className="text-sm text-muted-foreground">{natural.why}</p>}
              <div className="flex gap-2">
                <Button size="sm" onClick={() => { setInput(natural.natural); setNatural(null); }}>
                  Use this
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setNatural(null)}>
                  Keep mine
                </Button>
              </div>
            </div>
          )}

          {voiceOn ? (
            <VoiceBar
              phase={phase}
              partner={partner}
              listening={listening}
              transcript={live.transcript}
              recordingSeconds={recorder.recording ? recorder.seconds : null}
              muted={muted}
              canReplay={Boolean(lastReply)}
              onMic={() => void micTap()}
              onPause={togglePause}
              onStop={stopTalkingNow}
              onReplay={() => lastReply && void speak(lastReply.text, () => setPhase("ready"))}
              onMute={() => setMuted(!muted)}
              onText={stopVoiceMode}
              onHelp={() => setHelpOpen(true)}
            />
          ) : (
            <>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => setHelpOpen(true)} disabled={working}>
                  <Lightbulb /> Help me reply
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void onNatural()} disabled={!input.trim() || busy !== null || working}>
                  {busy === "natural" ? <Loader2 className="animate-spin" /> : <WandSparkles />} Make it natural
                </Button>
              </div>
              <form onSubmit={onSubmit} className="flex items-end gap-2">
                <MicButton listening={false} size="md" onClick={() => void micTap()} disabled={working} label="Start voice chat" />
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send(input, false);
                    }
                  }}
                  rows={1}
                  maxLength={1500}
                  placeholder={`Say something to ${partner}…`}
                  aria-label="Your message"
                  className="max-h-32 min-h-14 min-w-0 flex-1 resize-none rounded-2xl border border-input bg-card px-4 py-4 text-base shadow-soft outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                />
                <Button type="submit" size="icon-lg" className="size-14 shrink-0 rounded-full" disabled={!input.trim() || working} aria-label="Send">
                  <Send className="size-5" />
                </Button>
              </form>
            </>
          )}
        </div>
      )}

      <HelpReplySheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        chatId={id}
        speak={(t) => void speak(t, () => setPhase(voiceOnRef.current ? "ready" : "ready"))}
        onUse={(t) => {
          setHelpOpen(false);
          void send(t, false);
        }}
        onEdit={(t) => {
          setHelpOpen(false);
          if (voiceOnRef.current) stopVoiceMode();
          setInput(t);
        }}
      />

      <Sheet open={scenarioOpen} onOpenChange={setScenarioOpen} title="Change scenario" description="The chat goes on in a new situation.">
        <div className="space-y-4 pb-2">
          {FRIEND_GROUPS.map((g) => (
            <section key={g.id} className="space-y-2">
              <h3 className="text-base font-bold">
                {g.emoji} {g.label}
              </h3>
              <div className="flex flex-wrap gap-2">
                {g.scenarios.map((s) => (
                  <Chip key={s.id} selected={s.id === scenarioId} onClick={() => void onScenario(s.id)} disabled={s.id === scenarioId}>
                    <span aria-hidden>{s.emoji}</span> {s.label}
                  </Chip>
                ))}
              </div>
            </section>
          ))}
        </div>
      </Sheet>

      <div ref={bottomRef} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function PartnerAvatar({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-rose-100 font-bold text-rose-700 dark:bg-rose-500/20 dark:text-rose-200",
        size === "sm" ? "size-8 text-sm" : "size-12 text-lg",
      )}
    >
      {name.slice(0, 1)}
    </span>
  );
}

function SessionTimer({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="shrink-0 rounded-full bg-muted px-3 py-1 text-sm font-semibold tabular-nums" aria-label="Session time">
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
    </span>
  );
}

/** Voice mode: one status line, the big mic, and a few small controls. */
function VoiceBar(p: {
  phase: Phase;
  partner: string;
  listening: boolean;
  transcript: string;
  recordingSeconds: number | null;
  muted: boolean;
  canReplay: boolean;
  onMic: () => void;
  onPause: () => void;
  onStop: () => void;
  onReplay: () => void;
  onMute: () => void;
  onText: () => void;
  onHelp: () => void;
}) {
  const status = p.phase === "speaking" ? `${p.partner} is speaking…` : p.phase === "thinking" ? `${p.partner} is thinking…` : PHASE_TEXT[p.phase];
  return (
    <div className="flex flex-col items-center gap-2 py-1">
      <p className="flex min-h-6 items-center gap-2 text-sm font-semibold" role="status" aria-live="polite">
        {(p.phase === "speaking" || p.phase === "listening") && (
          <span className={cn("size-2.5 rounded-full motion-safe:animate-pulse", p.phase === "listening" ? "bg-destructive" : "bg-primary")} aria-hidden />
        )}
        {(p.phase === "thinking" || p.phase === "processing") && <Loader2 className="size-4 animate-spin" aria-hidden />}
        {status}
        {p.recordingSeconds !== null && <span className="text-muted-foreground tabular-nums">{p.recordingSeconds}s · tap to send</span>}
      </p>
      {p.listening && p.transcript && <p className="max-w-full truncate text-base text-muted-foreground">“{p.transcript}”</p>}
      <div className="flex items-center gap-2">
        <IconButton label={p.phase === "paused" ? "Resume" : "Pause"} onClick={p.onPause}>
          {p.phase === "paused" ? <Play /> : <Pause />}
        </IconButton>
        <IconButton label="Replay last reply" onClick={p.onReplay} disabled={!p.canReplay || p.phase === "thinking"}>
          <RotateCcw />
        </IconButton>
        <MicButton listening={p.listening} onClick={p.onMic} disabled={p.phase === "thinking" || p.phase === "processing"} label={p.listening ? "Stop and send" : "Talk"} />
        <IconButton label="Stop speaking" onClick={p.onStop} disabled={p.phase !== "speaking"}>
          <Square />
        </IconButton>
        <IconButton label={p.muted ? "Voice replies: off" : "Voice replies: on"} onClick={p.onMute} pressed={!p.muted}>
          {p.muted ? <VolumeX /> : <Volume2 />}
        </IconButton>
      </div>
      <div className="flex gap-2">
        <Button variant="ghost" size="sm" onClick={p.onHelp}>
          <Lightbulb /> Help me reply
        </Button>
        <Button variant="ghost" size="sm" onClick={p.onText}>
          <Keyboard /> Type instead
        </Button>
      </div>
    </div>
  );
}

function IconButton(props: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      disabled={props.disabled}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.pressed}
      className="flex size-11 items-center justify-center rounded-full border bg-card text-foreground transition hover:bg-muted disabled:opacity-40 [&_svg]:size-5"
    >
      {props.children}
    </button>
  );
}

/** Practise mode: short coaching under my message (collapsible). */
function CoachBox({ coach }: { coach: NonNullable<FriendMessage["coach"]> }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="mt-1.5 w-full max-w-[85%] rounded-xl bg-success-soft/60 p-3 text-sm">
      <button type="button" onClick={() => setOpen(!open)} className="font-semibold text-success" aria-expanded={open}>
        {open ? "Coach tips ▴" : "Coach tips ▾"}
      </button>
      {open && (
        <dl className="mt-1 space-y-1">
          {coach.well && (
            <div>
              <dt className="inline font-semibold">👍 </dt>
              <dd className="inline">{coach.well}</dd>
            </div>
          )}
          {coach.natural && (
            <div>
              <dt className="inline font-semibold">More natural: </dt>
              <dd className="inline">“{coach.natural}”</dd>
            </div>
          )}
          {coach.expression && (
            <div>
              <dt className="inline font-semibold">Learn: </dt>
              <dd className="inline">{coach.expression}</dd>
            </div>
          )}
          {coach.next && (
            <div>
              <dt className="inline font-semibold">Keep it going: </dt>
              <dd className="inline">{coach.next}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

function SummaryCard(props: { summary: FriendSummary; track: boolean; confidence: number | null; onRate: (n: number) => void }) {
  const { summary } = props;
  return (
    <section className="space-y-3 rounded-card bg-card p-4 shadow-soft ring-1 ring-border">
      <h2 className="text-lg font-bold">Summary</h2>
      <p className="text-base">{summary.summary}</p>
      {summary.went_well.length > 0 && (
        <div>
          <h3 className="text-sm font-bold text-success">What went well</h3>
          <ul className="list-disc pl-5 text-base">
            {summary.went_well.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
      {summary.practise.length > 0 && (
        <div>
          <h3 className="text-sm font-bold">Next time</h3>
          <ul className="list-disc pl-5 text-base">
            {summary.practise.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
      {summary.phrases.length > 0 && (
        <div>
          <h3 className="text-sm font-bold">Useful phrases{props.track ? " (saved to your phrases)" : ""}</h3>
          <ul className="space-y-1 text-base">
            {summary.phrases.map((p) => (
              <li key={p.phrase}>
                <strong>{p.phrase}</strong> — <span className="text-muted-foreground">{p.meaning}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {props.track && (
        <div className="space-y-1">
          <p className="text-sm font-semibold">How confident did you feel? (only for you)</p>
          <div className="flex gap-1" role="radiogroup" aria-label="Confidence from 1 to 5">
            {[1, 2, 3, 4, 5].map((n) => (
              <Chip key={n} selected={props.confidence === n} onClick={() => props.onRate(n)} className="w-11 justify-center px-0" role="radio" aria-checked={props.confidence === n}>
                {n}
              </Chip>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/** "Help me reply": pick how I want to sound → up to 3 replies I can edit, copy, hear or send. */
function HelpReplySheet(props: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  chatId: string;
  speak: (text: string) => void;
  onUse: (text: string) => void;
  onEdit: (text: string) => void;
}) {
  const [intention, setIntention] = useState<Intention | null>(null);
  const [replies, setReplies] = useState<ReplyOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<number | null>(null);

  async function load(next: Intention) {
    setIntention(next);
    setLoading(true);
    setError(null);
    setReplies([]);
    const res = await helpMeReply(props.chatId, next);
    setLoading(false);
    if (res.ok) setReplies(res.replies);
    else setError(res.error);
  }

  async function copy(i: number, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(i);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setError("Could not copy here. Select the text and copy it yourself.");
    }
  }

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange} title="Help me reply" description="How do you want to sound?">
      <div className="space-y-4 pb-2">
        <div className="flex flex-wrap gap-2">
          {INTENTIONS.map((i) => (
            <Chip key={i.id} selected={intention === i.id} onClick={() => void load(i.id)} disabled={loading}>
              <span aria-hidden>{i.emoji}</span> {i.label}
            </Chip>
          ))}
        </div>
        {loading && (
          <p className="flex items-center gap-2 text-base text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Finding good replies…
          </p>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
        <ul className="space-y-3">
          {replies.map((r, i) => (
            <li key={`${intention}-${i}`} className="space-y-2 rounded-xl border p-3">
              <textarea
                value={r.text}
                onChange={(e) => setReplies((list) => list.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                rows={2}
                aria-label={`Reply idea ${i + 1} (you can edit it)`}
                className="w-full resize-none rounded-lg bg-muted/50 p-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              />
              {r.note && <p className="text-sm text-muted-foreground">{r.note}</p>}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => props.onUse(r.text)} disabled={!r.text.trim()}>
                  <Send /> Send
                </Button>
                <Button size="sm" variant="outline" onClick={() => props.onEdit(r.text)}>
                  Edit in box
                </Button>
                <Button size="sm" variant="ghost" onClick={() => props.speak(r.text)}>
                  <Volume2 /> Listen
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void copy(i, r.text)}>
                  <Copy /> {copied === i ? "Copied!" : "Copy"}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Sheet>
  );
}
