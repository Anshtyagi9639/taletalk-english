import { NextResponse } from "next/server";
import { connection } from "next/server";
import { pingDb } from "@/lib/db/postgres";

/**
 * GET /api/health → is the database reachable? For uptime monitors (e.g. a free cron ping,
 * which also keeps the free Atlas cluster from pausing). Shows no secrets and no user data.
 */
export async function GET() {
  await connection();
  const db = await pingDb();
  return NextResponse.json(
    { ok: db.ok, database: db.ok ? { ok: true, ms: db.ms } : { ok: false, error: db.error } },
    { status: db.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
