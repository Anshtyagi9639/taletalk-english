import { PlaySquare } from "lucide-react";
import { Suspense } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { ReaderTabs } from "@/components/reader/reader-tabs";
import { CardSkeleton } from "@/components/ui/skeleton";
import { WatchHistory } from "@/components/watch/watch-history";
import { WatchReader } from "@/components/watch/watch-reader";
import { getWatchHistory } from "@/lib/watch/queries";
import { isVideoId } from "@/lib/watch/youtube";

export const metadata = { title: "Watch & Read" };

export default function WatchPage({ searchParams }: PageProps<"/reader/watch">) {
  return (
    <>
      <ReaderTabs active="watch" />
      <PageHeader icon={PlaySquare} tone="rose" title="Watch & Read" description="Watch a YouTube video and read along with its transcript." />
      <div className="space-y-10">
        <Suspense fallback={<CardSkeleton lines={3} />}>
          {searchParams.then((sp) => {
            const v = typeof sp.v === "string" && isVideoId(sp.v) ? sp.v : null;
            const youtube = typeof sp.youtube === "string" ? sp.youtube.slice(0, 20) : null;
            return <WatchReader key={v ?? "new"} saved={null} initialVideoId={v} youtubeStatus={youtube} />;
          })}
        </Suspense>
        <Suspense fallback={<CardSkeleton lines={3} />}>
          <History />
        </Suspense>
      </div>
    </>
  );
}

async function History() {
  return <WatchHistory items={await getWatchHistory()} />;
}
