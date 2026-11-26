"use client";

import { Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { deleteFriendChats } from "@/app/(app)/friend/actions";
import type { FriendChatItem } from "@/lib/friend-queries";

/** My past friend chats: continue, delete one, or delete all. */
export function FriendHistory({ chats }: { chats: FriendChatItem[] }) {
  const router = useRouter();
  const [removed, setRemoved] = useState<string[]>([]);
  const [confirmAll, setConfirmAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = chats.filter((c) => !removed.includes(c.id));
  if (list.length === 0) return null;

  async function remove(id: string | "all") {
    setError(null);
    const res = await deleteFriendChats(id);
    if (!res.ok) {
      setError("Could not delete. Please try again.");
      return;
    }
    if (id === "all") {
      setRemoved(chats.map((c) => c.id));
      setConfirmAll(false);
    } else setRemoved((r) => [...r, id]);
    router.refresh();
  }

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xl font-bold">My conversations</h2>
        {confirmAll ? (
          <span className="flex items-center gap-2 text-sm">
            Delete all?
            <button type="button" onClick={() => void remove("all")} className="font-semibold text-destructive underline">
              Yes, delete
            </button>
            <button type="button" onClick={() => setConfirmAll(false)} className="underline">
              No
            </button>
          </span>
        ) : (
          <button type="button" onClick={() => setConfirmAll(true)} className="text-sm text-muted-foreground underline">
            Delete history
          </button>
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <ul className="divide-y overflow-hidden rounded-card bg-card shadow-soft ring-1 ring-border">
        {list.map((c) => (
          <li key={c.id} className="flex items-center gap-2 pr-2">
            <Link href={`/friend/${c.id}`} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 transition hover:bg-muted/60">
              <span className="text-xl" aria-hidden>
                {c.emoji}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base font-medium">{c.title}</span>
                <span className="block text-sm text-muted-foreground">
                  {c.turns} {c.turns === 1 ? "message" : "messages"} from you · {c.ended ? "finished" : "continue →"}
                </span>
              </span>
            </Link>
            <button
              type="button"
              onClick={() => void remove(c.id)}
              className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-destructive"
              aria-label={`Delete “${c.title}”`}
            >
              <Trash2 className="size-5" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
