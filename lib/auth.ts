import "server-only";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { nextCookies } from "better-auth/next-js";
import type { MongoClient } from "mongodb";
import { authHosts } from "@/lib/auth-hosts";
import { classifyDbError, redactDbMessage } from "@/lib/db/errors";
import { mongoClient, mongoEnv, prepareDb } from "@/lib/db/mongo";

/**
 * Login (email + password) with Better Auth, stored in MongoDB.
 *
 * - Passwords are hashed with scrypt (Better Auth default); plain passwords are never stored.
 * - The session lives in the `session` collection; the browser only gets an httpOnly,
 *   signed, Secure (on https) cookie, so page scripts cannot read it.
 * - Brute-force protection: sign-in and sign-up are rate-limited per IP, counted in MongoDB
 *   (memory counters do not work on serverless).
 * - Telemetry is off.
 * - Trusted hosts/origins come only from our own settings (lib/auth-hosts.ts) — never a "*.vercel.app" wildcard.
 *
 * Built on first use (not at import), so `next build` works without the env vars.
 */
function createAuth(client: MongoClient) {
  const env = mongoEnv();
  if (!env) throw new Error("MONGODB_URI / MONGODB_DB_NAME are missing.");
  const allowed = authHosts(process.env);
  if (allowed.hosts.length === 0) throw new Error("No login host is configured: set BETTER_AUTH_URL.");
  for (const why of allowed.ignored) console.warn(`[auth] ignored ${why}`); // names only, never values of secrets

  return betterAuth({
    appName: "TaleTalk",
    secret: process.env.BETTER_AUTH_SECRET,
    // Exact hosts only: the production site, explicit extra hosts, this project's preview (validated), localhost off Vercel.
    // A request for any other Host uses the production URL, and other origins fail the CSRF check.
    baseURL: { allowedHosts: allowed.hosts, fallback: allowed.fallback ?? undefined },
    database: mongodbAdapter(client.db(env.dbName), { client }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true, // log in right after "Create account" (no email check, like before)
      requireEmailVerification: false,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // extend at most once a day
      // A signed copy of the session in a cookie for 5 minutes, so not every page asks MongoDB.
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 60,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 }, // 5 tries a minute per IP
        "/sign-up/email": { window: 60 * 60, max: 5 }, // 5 new accounts an hour per IP
      },
    },
    advanced: {
      // Ids are uuid strings, like the old Supabase ids (our pages check ids with isUuid()).
      database: { generateId: () => crypto.randomUUID() },
      // Vercel sets this header itself (a client cannot fake it there).
      ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
    },
    telemetry: { enabled: false },
    // Better Auth's own log lines go through the same redaction as ours (no hosts, IPs, credentials, stack traces).
    logger: {
      level: "warn",
      log: (level, message, ...args) => {
        const extra = args
          .map((a) => (a instanceof Error || (a && typeof a === "object" && "message" in a) ? `${(a as Error).name ?? "Error"} category=${classifyDbError(a)} ${redactDbMessage(String((a as Error).message), process.env.MONGODB_URI?.trim())}` : ""))
          .filter(Boolean)
          .join(" ");
        const line = `[auth] ${redactDbMessage(String(message), process.env.MONGODB_URI?.trim())}${extra ? ` — ${extra}` : ""}`;
        if (level === "error") console.error(line);
        else console.warn(line);
      },
    },
    plugins: [nextCookies()], // lets Server Actions set the login cookie
  });
}

type Auth = ReturnType<typeof createAuth>;
/** One Better Auth per MongoDB client (a new client after an outage gets a new one). */
const byClient = new WeakMap<MongoClient, Auth>();

export function getAuth(): Auth {
  const client = mongoClient();
  let auth = byClient.get(client);
  if (!auth) {
    auth = createAuth(client);
    byClient.set(client, auth);
  }
  return auth;
}

/** Better Auth, after the database connection (and the proxy bridge, in proxy mode) is ready. Use this one. */
export async function getAuthReady(): Promise<Auth> {
  await prepareDb();
  return getAuth();
}

/** True when the login settings are present (the login page explains what is missing). */
export function authConfigured() {
  return (
    mongoEnv() !== null &&
    (process.env.NODE_ENV !== "production" || Boolean(process.env.BETTER_AUTH_SECRET)) &&
    authHosts(process.env).hosts.length > 0
  );
}
