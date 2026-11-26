import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { FriendRoom } from "@/components/friend/friend-room";
import { CardSkeleton } from "@/components/ui/skeleton";
import { getFriendChat } from "@/lib/friend-queries";
import { getVoicePrefs } from "@/lib/reader/queries";

export const metadata = { title: "Talk to a Friend" };

export default function FriendChatPage({ params, searchParams }: PageProps<"/friend/[id]">) {
  return (
    <>
      <Link href="/friend" className="mb-3 inline-flex items-center gap-1 text-base text-muted-foreground hover:underline">
        <ArrowLeft className="size-4" /> Talk to a Friend
      </Link>
      <Suspense fallback={<CardSkeleton lines={5} />}>
        {Promise.all([params, searchParams]).then(([{ id }, sp]) => (
          <Chat id={id} startVoice={sp.voice === "1"} />
        ))}
      </Suspense>
    </>
  );
}

async function Chat({ id, startVoice }: { id: string; startVoice: boolean }) {
  const [chat, voice] = await Promise.all([getFriendChat(id), getVoicePrefs()]);
  if (!chat) notFound(); // not mine, or does not exist
  return (
    <FriendRoom
      key={chat.id}
      id={chat.id}
      scenario={chat.scenario}
      mode={chat.mode}
      track={chat.track}
      initialMessages={chat.messages}
      ended={chat.ended}
      initialSummary={chat.summary}
      initialConfidence={chat.confidence}
      startVoice={startVoice}
      voice={voice.voice}
      speed={voice.speed}
    />
  );
}
