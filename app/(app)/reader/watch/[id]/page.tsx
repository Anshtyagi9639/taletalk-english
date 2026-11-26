import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ReaderTabs } from "@/components/reader/reader-tabs";
import { CardSkeleton } from "@/components/ui/skeleton";
import { WatchReader } from "@/components/watch/watch-reader";
import { getWatchItem } from "@/lib/watch/queries";

export const metadata = { title: "Watch & Read" };

export default function SavedWatchPage({ params }: PageProps<"/reader/watch/[id]">) {
  return (
    <>
      <ReaderTabs active="watch" />
      <Link href="/reader/watch" className="mb-3 inline-flex items-center gap-1 text-base text-muted-foreground hover:underline">
        <ArrowLeft className="size-4" /> Watch &amp; Read
      </Link>
      <Suspense fallback={<CardSkeleton lines={6} />}>
        {params.then(({ id }) => (
          <Saved id={id} />
        ))}
      </Suspense>
    </>
  );
}

async function Saved({ id }: { id: string }) {
  const item = await getWatchItem(id);
  if (!item) notFound(); // not mine, or not found
  return (
    <WatchReader
      key={`${item.id}-${item.updated_at}`}
      saved={{ id: item.id, video_id: item.video_id, title: item.title, cues: item.cues, timed: item.timed, summary: item.summary, quiz: item.quiz }}
      initialVideoId={null}
      youtubeStatus={null}
    />
  );
}
