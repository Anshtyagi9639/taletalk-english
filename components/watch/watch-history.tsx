import Link from "next/link";
import type { WatchListItem } from "@/lib/watch/queries";

/** My saved videos (newest first). Rename / delete are on each video's page. */
export function WatchHistory({ items }: { items: WatchListItem[] }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-xl font-bold">My reading history</h2>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((w) => (
          <li key={w.id}>
            <Link href={`/reader/watch/${w.id}`} className="flex gap-3 rounded-card bg-card p-3 shadow-soft ring-1 ring-border transition hover:bg-muted/50">
              {/* The official YouTube thumbnail (an image from YouTube, not stored by us). */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`https://i.ytimg.com/vi/${w.video_id}/mqdefault.jpg`} alt="" width={120} height={68} loading="lazy" className="h-[68px] w-[120px] shrink-0 rounded-lg bg-muted object-cover" />
              <span className="min-w-0">
                <span className="line-clamp-2 text-base font-semibold">{w.title}</span>
                <span className="block text-sm text-muted-foreground">{w.lines} lines</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
