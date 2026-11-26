import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/** Pages and routes you can open without logging in. */
const PUBLIC_PATHS = ["/login", "/offline", "/api/health"];
/** Login routes: always let them through (they handle the cookie themselves). */
const AUTH_PATHS = ["/api/auth/", "/auth/"];

/**
 * Next.js 16 name for "middleware". Runs before every page request.
 * This is only a quick cookie check (Next.js docs: no database work in the proxy).
 * The real check is on the server in lib/session.ts: every page and action asks
 * MongoDB whether the session is valid, and an old cookie is cleared at /auth/expired.
 */
export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  if (AUTH_PATHS.some((p) => path.startsWith(p))) return NextResponse.next();

  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
  const hasSession = Boolean(getSessionCookie(request));

  if (!hasSession && !isPublic) return redirectTo(request, "/login");
  if (hasSession && path === "/login") return redirectTo(request, "/");
  return NextResponse.next();
}

function redirectTo(request: NextRequest, pathname: string) {
  const url = request.nextUrl.clone();
  url.pathname = pathname;
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: [
    // Skip static files, images, the favicon, the app manifest (browsers fetch it without
    // the login cookie) and sw.js (the offline helper must load without a login redirect).
    "/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|sw\.js|.*\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
