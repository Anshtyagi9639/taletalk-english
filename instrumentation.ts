/**
 * Runs once when the server starts (Next.js instrumentation).
 * Installs the log redaction safety net in the Node.js runtime (not in Edge, not in the browser).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { installLogRedaction } = await import("./lib/log-redaction");
  installLogRedaction();
}
