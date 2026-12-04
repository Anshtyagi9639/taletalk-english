import { DatabaseZap } from "lucide-react";
import { connection } from "next/server";
import { dbSetupProblem, pingDb } from "@/lib/db/postgres";

/**
 * Shows a clear message when the database is not set up or cannot be reached
 * (instead of a confusing error on every page). Inside <Suspense>, so it never slows the page.
 */
export async function SetupNotice() {
  await connection(); // check at request time, never while building
  const problem = dbSetupProblem();
  if (problem === "DATABASE_URL is not set") {
    return (
      <Notice title="Almost ready: the database is not set up.">
        Add <code className="rounded bg-card px-1">DATABASE_URL</code> (Neon → Connect → pooled connection string) to{" "}
        <code className="rounded bg-card px-1">.env.local</code> (or Vercel → Settings → Environment Variables), then restart the app.
      </Notice>
    );
  }
  if (problem) {
    // Names only (never values).
    return <Notice title="Almost ready: the database settings are not right.">{problem}. Then redeploy / restart the app.</Notice>;
  }
  const db = await pingDb();
  if (db.ok) return null;
  return (
    <Notice title="We can't reach the database right now.">
      Please try again in a minute. If it keeps happening: in Neon, check that the project is active and its free limits are not used up.
    </Notice>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div role="alert" className="mb-6 flex gap-3 rounded-card bg-warm-soft p-4 text-foreground">
      <DatabaseZap className="mt-0.5 size-6 shrink-0" aria-hidden />
      <div className="space-y-1 text-base">
        <p className="font-semibold">{title}</p>
        <p>{children}</p>
      </div>
    </div>
  );
}
