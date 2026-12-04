import { MessageSquareQuote } from "lucide-react";
import { Suspense } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { BackToPractice } from "@/components/practice/back-to-practice";
import { PhraseFinder } from "@/components/practice/phrase-finder";
import { SavedPhrases, type SavedPhrase } from "@/components/practice/saved-phrases";
import { desc } from "drizzle-orm";
import { outAll } from "@/lib/db/scoped";
import { requireUserDb } from "@/lib/session";

export const metadata = { title: "Situation Phrases" };

export default function PhrasesPage() {
  return (
    <>
      <BackToPractice />
      <PageHeader icon={MessageSquareQuote} tone="amber" title="Situation Phrases" description="The right words for real situations." />
      <div className="space-y-10">
        <PhraseFinder />
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">My saved phrases</h2>
          <Suspense fallback={<div className="h-24 animate-pulse rounded-xl bg-muted" />}>
            <MyPhrases />
          </Suspense>
        </section>
      </div>
    </>
  );
}

/** Reads my phrases (login cookie → inside <Suspense>). */
async function MyPhrases() {
  const db = await requireUserDb();
  const docs = await db.saved_phrases.find({ columns: ["situation", "phrase", "usage_note"], orderBy: desc(db.saved_phrases.t.created_at), limit: 200 });
  return <SavedPhrases phrases={outAll<SavedPhrase>(docs).map((p) => ({ ...p, usage_note: p.usage_note ?? null }))} />;
}
