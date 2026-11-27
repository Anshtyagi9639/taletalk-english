import { NextResponse, type NextRequest } from "next/server";
import { getAuthReady } from "@/lib/auth";
import { clearAuthCookies } from "../clear-cookies";

/** POST /auth/signout → log out (delete the session in MongoDB) and go back to the login page. */
export async function POST(request: NextRequest) {
  try {
    await (await getAuthReady()).api.signOut({ headers: request.headers });
  } catch {
    // Already logged out, or the database is down: the cookie is cleared below anyway.
  }
  // 303 = after a form POST, open the next page with GET.
  return clearAuthCookies(request, NextResponse.redirect(new URL("/login", request.url), { status: 303 }));
}
