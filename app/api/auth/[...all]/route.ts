import { toNextJsHandler } from "better-auth/next-js";
import { NextResponse } from "next/server";
import { authConfigured, getAuthReady } from "@/lib/auth";
import { isDbDown, logDbError, pingDb } from "@/lib/db/postgres";

/**
 * Better Auth's routes: /api/auth/sign-in/email, /api/auth/sign-up/email, /api/auth/sign-out, ...
 * If the database cannot be reached we answer 503 + code DB_DOWN (the login form shows a clear message).
 */
async function handler(request: Request) {
  const dbDown = () => NextResponse.json({ code: "DB_DOWN", message: "Database unreachable" }, { status: 503 });
  // Missing settings (database, secret or login host): a clear answer instead of a crash.
  if (!authConfigured()) return NextResponse.json({ code: "AUTH_NOT_CONFIGURED", message: "Login is not set up" }, { status: 503 });
  try {
    const response = await (await getAuthReady()).handler(request);
    if (response.status >= 500 && !(await pingDb()).ok) return dbDown();
    return response;
  } catch (err) {
    logDbError("auth route", err);
    if (isDbDown(err) || !(await pingDb()).ok) return dbDown();
    return NextResponse.json({ code: "SERVER_ERROR", message: "Something went wrong" }, { status: 500 });
  }
}

export const { GET, POST } = toNextJsHandler(handler);
