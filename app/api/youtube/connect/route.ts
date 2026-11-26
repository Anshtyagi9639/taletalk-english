import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/session";
import { ownerImportConfigured, YT_SCOPE } from "@/lib/watch/server";
import { isVideoId } from "@/lib/watch/youtube";

/**
 * GET /api/youtube/connect?v=VIDEO_ID → Google sign-in (only to import captions of MY OWN videos).
 * A random `state` in an httpOnly cookie protects the callback against forged requests.
 */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser().catch(() => null);
  if (!user) return NextResponse.redirect(new URL("/login", request.url));
  const videoId = request.nextUrl.searchParams.get("v") ?? "";
  const back = new URL(`/reader/watch${isVideoId(videoId) ? `?v=${videoId}` : ""}`, request.url);
  if (!ownerImportConfigured()) return NextResponse.redirect(back);

  const state = crypto.randomUUID();
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.searchParams.set("client_id", process.env.GOOGLE_CLIENT_ID!.trim());
  auth.searchParams.set("redirect_uri", new URL("/api/youtube/callback", request.url).toString());
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", YT_SCOPE);
  auth.searchParams.set("access_type", "online"); // no long-lived refresh token
  auth.searchParams.set("include_granted_scopes", "true");
  auth.searchParams.set("prompt", "select_account");
  auth.searchParams.set("state", state);

  const res = NextResponse.redirect(auth);
  res.cookies.set("yt_oauth", JSON.stringify({ state, v: isVideoId(videoId) ? videoId : "", u: user.id }), {
    httpOnly: true,
    secure: request.nextUrl.protocol === "https:",
    sameSite: "lax",
    path: "/api/youtube",
    maxAge: 600,
  });
  return res;
}
