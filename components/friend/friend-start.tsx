"use client";

import { Loader2, Mic } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { startFriendChat } from "@/app/(app)/friend/actions";
import { Chip } from "@/components/ui/chip";
import { FRIEND_GROUPS, type FriendMode } from "@/lib/friend";
import { cn } from "@/lib/utils";

/** Choose a scenario + mode, then one big "Start Talking" button. */
export function FriendStart() {
  const router = useRouter();
  const [groupId, setGroupId] = useState(FRIEND_GROUPS[0].id);
  const [scenario, setScenario] = useState(FRIEND_GROUPS[0].scenarios[1].id);
  const [mode, setMode] = useState<FriendMode>("talk");
  const [track, setTrack] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const group = FRIEND_GROUPS.find((g) => g.id === groupId) ?? FRIEND_GROUPS[0];

  async function start(voice: boolean) {
    setBusy(true);
    setError(null);
    const res = await startFriendChat({ scenario, mode, track });
    if (!res.ok) {
      setError(res.error);
      setBusy(false);
      return;
    }
    // ?voice=1 → the chat room starts listening right away (the tap here counts as "I started voice").
    router.push(`/friend/${res.id}${voice ? "?voice=1" : ""}`);
  }

  return (
    <section className="space-y-5 rounded-card bg-card p-4 shadow-soft ring-1 ring-border sm:p-6">
      <div className="space-y-2">
        <h2 className="text-lg font-bold">1. Where are we?</h2>
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:px-0" role="group" aria-label="Scenario groups">
          {FRIEND_GROUPS.map((g) => (
            <Chip
              key={g.id}
              selected={g.id === groupId}
              onClick={() => {
                setGroupId(g.id);
                setScenario(g.scenarios[0].id);
              }}
            >
              <span aria-hidden>{g.emoji}</span> {g.label}
            </Chip>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">{group.hint}</p>
        <ul className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Scenario">
          {group.scenarios.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                role="radio"
                aria-checked={s.id === scenario}
                onClick={() => setScenario(s.id)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border p-3 text-left text-base transition",
                  s.id === scenario ? "border-primary bg-primary-soft font-semibold" : "hover:bg-muted/60",
                )}
              >
                <span className="text-xl" aria-hidden>
                  {s.emoji}
                </span>
                <span className="min-w-0 flex-1">{s.label}</span>
              </button>
            </li>
          ))}
        </ul>
        {group.id === "romantic" || group.id === "first-meeting" ? (
          <p className="text-sm text-muted-foreground">
            Your partner here is an AI playing a role, so you can practise kind, honest conversations. No pickup lines — just real you.
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <h2 className="text-lg font-bold">2. How do you want to practise?</h2>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Mode">
          <ModeCard active={mode === "talk"} onClick={() => setMode("talk")} title="Just Talk" text="A relaxed chat. No lessons, no corrections." />
          <ModeCard active={mode === "coach"} onClick={() => setMode("coach")} title="Practise & Improve" text="Short tips after each message: a natural way to say it, one new expression." />
        </div>
        <label className="flex items-center gap-2 pt-1 text-sm">
          <input type="checkbox" checked={track} onChange={(e) => setTrack(e.target.checked)} className="size-4 accent-[var(--primary)]" />
          Save my progress (minutes, phrases and mistakes go to Progress)
        </label>
      </div>

      {error && (
        <p role="alert" className="rounded-xl bg-destructive-soft p-3 text-base text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-col gap-2 sm:flex-row">
        <button
          type="button"
          onClick={() => void start(true)}
          disabled={busy}
          className="flex h-14 flex-1 items-center justify-center gap-2 rounded-2xl bg-primary text-lg font-bold text-primary-foreground shadow-soft transition hover:bg-primary/90 active:scale-[0.99] disabled:opacity-70"
        >
          {busy ? <Loader2 className="size-5 animate-spin" /> : <Mic className="size-5" />} Start Talking
        </button>
        <button
          type="button"
          onClick={() => void start(false)}
          disabled={busy}
          className="h-14 rounded-2xl border px-5 text-base font-semibold transition hover:bg-muted/60 disabled:opacity-70"
        >
          Type instead
        </button>
      </div>
    </section>
  );
}

function ModeCard(props: { active: boolean; onClick: () => void; title: string; text: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.active}
      onClick={props.onClick}
      className={cn("rounded-xl border p-3 text-left transition", props.active ? "border-primary bg-primary-soft" : "hover:bg-muted/60")}
    >
      <span className="block text-base font-bold">{props.title}</span>
      <span className="block text-sm text-muted-foreground">{props.text}</span>
    </button>
  );
}
