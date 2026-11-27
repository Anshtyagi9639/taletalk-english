import { DatabaseZap } from "lucide-react";
import { connection } from "next/server";
import { connectionMode, dbSetupProblem, mongoEnv, pingDb } from "@/lib/db/mongo";

/**
 * Shows a clear message when the database is not set up or cannot be reached
 * (instead of a confusing error on every page). Inside <Suspense>, so it never slows the page.
 */
export async function SetupNotice() {
  await connection(); // check at request time, never while building
  if (connectionMode() === "invalid") {
    // Names only (never values): e.g. "missing: MONGODB_PROXY_PASSWORD".
    return <Notice title="Almost ready: the database proxy settings are not complete.">{dbSetupProblem()}. Then redeploy / restart the app.</Notice>;
  }
  if (!mongoEnv()) {
    return (
      <Notice title="Almost ready: the database is not set up.">
        Add <code className="rounded bg-card px-1">MONGODB_URI</code> and <code className="rounded bg-card px-1">MONGODB_DB_NAME</code> to{" "}
        <code className="rounded bg-card px-1">.env.local</code> (or Vercel → Settings → Environment Variables), then restart the app.
      </Notice>
    );
  }
  const db = await pingDb();
  if (db.ok) return null;
  return (
    <Notice title="We can't reach the database right now.">
      Please try again in a minute. If it keeps happening: in MongoDB Atlas, check that the cluster is not paused and that
      Network Access allows this app.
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
