import type { NextRequest, NextResponse } from "next/server";

/** Deletes every Better Auth cookie (session token + cached session) on a response. */
export function clearAuthCookies(request: NextRequest, response: NextResponse) {
  for (const { name } of request.cookies.getAll()) {
    // "__Secure-" cookies can only be changed with the Secure flag (https).
    const secure = name.startsWith("__Secure-") || request.nextUrl.protocol === "https:";
    if (name.includes("better-auth.")) response.cookies.set(name, "", { path: "/", maxAge: 0, secure });
  }
  return response;
}
