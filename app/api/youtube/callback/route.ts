import { NextResponse, type NextRequest } from "next/server";
import { logDbError } from "@/lib/db/postgres";
import { userDb } from "@/lib/session";
import { isVideoId } from "@/lib/watch/youtube";

/** GET /api/youtube/callback → Google sends me back here: check `state`, get a 1-hour access token, keep it on the server. */
export async function GET(request: NextRequest) {
  let saved: { state?: string; v?: string; u?: string } = {};
  try {
    saved = JSON.parse(request.cookies.get("yt_oauth")?.value ?? "{}");
  } catch {
    // broken cookie → treated as missing
  }
  const v = isVideoId(saved.v ?? "") ? saved.v! : "";
  const back = (status: string) => {
    const url = new URL("/reader/watch", request.url);
    if (v) url.searchParams.set("v", v);
    url.searchParams.set("youtube", status);
    const res = NextResponse.redirect(url);
    res.cookies.set("yt_oauth", "", { path: "/api/youtube", maxAge: 0 });
    return res;
  };

  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  if (request.nextUrl.searchParams.get("error")) return back("cancelled");
  if (!code || !state || !saved.state || state !== saved.state) return back("failed");

  const db = await userDb().catch(() => null);
  if (!db || db.userId !== saved.u) return back("failed"); // must be the same TaleTalk user who started

  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID?.trim() ?? "",
        client_secret: process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
        redirect_uri: new URL("/api/youtube/callback", request.url).toString(),
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[youtube] token exchange HTTP ${res.status}`);
      return back("failed");
    }
    const token = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!token.access_token) return back("failed");
    const seconds = Math.min(3600, Math.max(60, Number(token.expires_in) || 3600));
    const fields = { access_token: token.access_token, expires_at: new Date(Date.now() + seconds * 1000) };
    await db.youtube_tokens.upsert(fields, { target: [db.youtube_tokens.t.user_id], set: fields });
    return back("connected");
  } catch (err) {
    logDbError("youtube callback", err);
    return back("failed");
  }
}
