import { BookOpen, PlaySquare } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

/** Reader: "Books" (existing reading) or "Watch & Read" (YouTube + transcript). Server-safe (no icons passed in). */
export function ReaderTabs({ active }: { active: "books" | "watch" }) {
  const tab = (on: boolean) =>
    cn(
      "flex h-11 flex-1 items-center justify-center gap-2 rounded-xl text-base font-semibold transition sm:flex-none sm:px-5",
      on ? "bg-card text-foreground shadow-soft ring-1 ring-border" : "text-muted-foreground hover:text-foreground",
    );
  return (
    <nav aria-label="Reading activities" className="mb-5 flex gap-1 rounded-2xl bg-muted p-1 sm:inline-flex">
      <Link href="/reader" className={tab(active === "books")} aria-current={active === "books" ? "page" : undefined}>
        <BookOpen className="size-5" aria-hidden /> Books
      </Link>
      <Link href="/reader/watch" className={tab(active === "watch")} aria-current={active === "watch" ? "page" : undefined}>
        <PlaySquare className="size-5" aria-hidden /> Watch &amp; Read
      </Link>
    </nav>
  );
}
