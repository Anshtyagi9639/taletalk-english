import { HeartHandshake } from "lucide-react";
import { Suspense } from "react";
import { FriendHistory } from "@/components/friend/friend-history";
import { FriendStart } from "@/components/friend/friend-start";
import { PageHeader } from "@/components/layout/page-header";
import { CardSkeleton } from "@/components/ui/skeleton";
import { getFriendStats, getRecentFriendChats } from "@/lib/friend-queries";

export const metadata = { title: "Talk to a Friend" };

export default function FriendPage() {
  return (
    <>
      <PageHeader
        icon={HeartHandshake}
        tone="rose"
        title="Talk to a Friend"
        description="Speak naturally. Connect confidently. Be yourself."
      />
      <div className="space-y-8">
        <FriendStart />
        <Suspense fallback={<CardSkeleton lines={4} />}>
          <FriendHome />
        </Suspense>
      </div>
    </>
  );
}

/** My stats + recent chats (reads my data → inside <Suspense>). */
async function FriendHome() {
  const [stats, recent] = await Promise.all([getFriendStats(), getRecentFriendChats()]);
  return (
    <div className="space-y-6">
      {stats.chats > 0 && (
        <section aria-label="My practice" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat value={stats.chats} label={stats.chats === 1 ? "conversation" : "conversations"} />
          <Stat value={stats.minutes} label="minutes" />
          <Stat value={stats.scenarios} label={stats.scenarios === 1 ? "scenario tried" : "scenarios tried"} />
          <Stat value={stats.confidence ?? "–"} label="avg. confidence (1-5)" />
        </section>
      )}
      <FriendHistory chats={recent} />
    </div>
  );
}

function Stat({ value, label }: { value: number | string; label: string }) {
  return (
    <div className="rounded-card bg-card p-3 shadow-soft ring-1 ring-border">
      <p className="text-2xl font-bold tabular-nums">{value}</p>
      <p className="text-sm text-muted-foreground">{label}</p>
    </div>
  );
}
