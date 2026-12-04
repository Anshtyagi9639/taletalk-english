import { formatWithOptions } from "node:util";
import { redactText } from "@/lib/db/errors";

/**
 * Safety net for server logs (installed once from instrumentation.ts, Node.js runtime only).
 * Every console.log / info / warn / error line — ours AND libraries' (e.g. Better Auth's MongoDB adapter,
 * which prints whole driver errors) — is formatted to text first, then secrets are removed:
 * the exact values of secret env vars, connection strings, Atlas host names and IP addresses.
 */

/** Env vars whose VALUES must never appear in logs. */
const SECRET_NAME = /(KEY|SECRET|PASSWORD|TOKEN|URI|DATABASE_URL(_UNPOOLED)?|_USERNAME|_PROXY_HOST)$/;

function secretValues() {
  return Object.entries(process.env)
    .filter(([name, value]) => SECRET_NAME.test(name) && !name.startsWith("NEXT_PUBLIC_") && value && value.trim().length >= 4)
    .map(([, value]) => value!.trim());
}

/**
 * In production an Error is logged as "Name: message [cause: Name: message]" — no stack trace and no dump of
 * internal driver state (server lists, topology). In development (npm run dev) the full error stays visible.
 */
function compactError(value: unknown, depth = 0): unknown {
  if (!(value instanceof Error)) return value;
  const code = (value as { code?: unknown }).code;
  const cause = (value as { cause?: unknown }).cause;
  const head = `${value.name}${code !== undefined ? ` (code ${String(code)})` : ""}: ${value.message}`;
  return cause instanceof Error && depth < 3 ? `${head} [cause: ${compactError(cause, depth + 1)}]` : head;
}

let installed = false;

export function installLogRedaction() {
  if (installed) return;
  installed = true;
  const secrets = secretValues();
  const production = process.env.NODE_ENV === "production";
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      try {
        const parts = production ? args.map((a) => compactError(a)) : args;
        // depth 2-3: enough to see what went wrong, not a whole object tree; no colours in log files.
        original(redactText(formatWithOptions({ colors: false, depth: production ? 2 : 3 }, ...parts), secrets));
      } catch {
        original("[log] (a log line could not be formatted safely and was dropped)");
      }
    };
  }
}
