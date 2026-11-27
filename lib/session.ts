import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { authConfigured, getAuthReady } from "@/lib/auth";
import { DB_DOWN, DbError, isDbDown, logDbError } from "@/lib/db/mongo";
import { userDbFor, type UserDb } from "@/lib/db/scoped";

export type CurrentUser = { id: string; email: string };

/**
 * The logged-in user, checked on the server (signed cookie + session in MongoDB), or null.
 * Cached for one request. It reads cookies and the clock, so call it inside <Suspense>.
 * If the database cannot be reached it throws a DbError with a friendly message.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  await connection(); // the session check reads the clock: request time only
  if (!authConfigured()) return null;
  try {
    const session = await (await getAuthReady()).api.getSession({ headers: await headers() });
    return session ? { id: session.user.id, email: session.user.email } : null;
  } catch (err) {
    if (isDbDown(err)) {
      logDbError("getSession", err);
      throw new DbError(DB_DOWN, { cause: err });
    }
    throw err;
  }
});

/** My collections (every query limited to my documents), or null when logged out. */
export const userDb = cache(async (): Promise<UserDb | null> => {
  const user = await getCurrentUser();
  return user ? userDbFor(user.id) : null;
});

/**
 * For pages: my collections, or go to the login page.
 * (/auth/expired clears an old cookie first, so the proxy does not send me back here.)
 */
export async function requireUserDb(): Promise<UserDb> {
  const db = await userDb();
  if (!db) redirect("/auth/expired");
  return db;
}

/**
 * For Server Actions: my collections, or a friendly error message to show
 * ("Please log in again." or "We can't reach the database…"). Never throws.
 */
export async function actionDb(): Promise<UserDb | string> {
  try {
    return (await userDb()) ?? "Please log in again.";
  } catch (err) {
    if (!isDbDown(err) && !(err instanceof DbError)) logDbError("actionDb", err);
    return err instanceof DbError ? err.message : DB_DOWN;
  }
}
