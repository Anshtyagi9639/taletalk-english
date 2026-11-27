/**
 * Optional SOCKS5 proxy for the MongoDB connection (Vercel → fixed-IP proxy → Atlas).
 * Pure (no imports): used by lib/db/mongo.ts, scripts/db-diagnose.mjs and the tests.
 *
 * - None of the 4 variables set → "direct" (local development, unchanged).
 * - All 4 set and valid           → "proxy".
 * - Some set, or a value invalid  → "invalid": the app does NOT connect at all (it never silently
 *   falls back to a direct connection). The error names the problem, never the values.
 */

export const PROXY_VARS = ["MONGODB_PROXY_HOST", "MONGODB_PROXY_PORT", "MONGODB_PROXY_USERNAME", "MONGODB_PROXY_PASSWORD"] as const;

export type ProxyConfig =
  | { mode: "direct" }
  | { mode: "proxy"; host: string; port: number; username: string; password: string }
  | { mode: "invalid"; problem: string };

type Env = Record<string, string | undefined>;

/** IPv4, a bracket-less IPv6 address, or a DNS host name. No scheme, path, port, user or spaces. */
function validProxyHost(h: string): boolean {
  if (/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^[0-9a-f:]+$/i.test(h) && h.includes(":") && h.split(":").length <= 8) return true;
  if (h.length > 253 || !/^[a-z0-9.-]+$/i.test(h)) return false;
  if (h.toLowerCase() === "localhost") return true;
  const labels = h.split(".");
  // A DNS name ends with a real top-level domain (letters), so "999.1.1.1x" (a mistyped IP) is refused.
  return labels.length >= 2 && labels.every((l) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i.test(l)) && /^[a-z]{2,63}$/i.test(labels.at(-1)!);
}

/** RFC 1929: user name and password are 1-255 bytes. */
const okCredential = (s: string) => {
  const n = new TextEncoder().encode(s).length;
  return n >= 1 && n <= 255 && !/[\r\n\0]/.test(s);
};

export function proxyConfig(env: Env): ProxyConfig {
  const raw = Object.fromEntries(PROXY_VARS.map((k) => [k, env[k]?.trim() ?? ""])) as Record<(typeof PROXY_VARS)[number], string>;
  const set = PROXY_VARS.filter((k) => raw[k] !== "");
  if (set.length === 0) return { mode: "direct" };
  if (set.length < PROXY_VARS.length) {
    const missing = PROXY_VARS.filter((k) => raw[k] === "");
    return { mode: "invalid", problem: `incomplete proxy settings: set all four MONGODB_PROXY_* variables (missing: ${missing.join(", ")})` };
  }
  if (!validProxyHost(raw.MONGODB_PROXY_HOST)) {
    return { mode: "invalid", problem: "MONGODB_PROXY_HOST must be a plain IP address or host name (no scheme, port, path or user)" };
  }
  if (!/^\d{1,5}$/.test(raw.MONGODB_PROXY_PORT) || Number(raw.MONGODB_PROXY_PORT) < 1 || Number(raw.MONGODB_PROXY_PORT) > 65535) {
    return { mode: "invalid", problem: "MONGODB_PROXY_PORT must be a whole number from 1 to 65535" };
  }
  if (!okCredential(raw.MONGODB_PROXY_USERNAME) || !okCredential(raw.MONGODB_PROXY_PASSWORD)) {
    return { mode: "invalid", problem: "MONGODB_PROXY_USERNAME and MONGODB_PROXY_PASSWORD must each be 1-255 bytes without line breaks" };
  }
  return {
    mode: "proxy",
    host: raw.MONGODB_PROXY_HOST,
    port: Number(raw.MONGODB_PROXY_PORT),
    username: raw.MONGODB_PROXY_USERNAME,
    password: raw.MONGODB_PROXY_PASSWORD,
  };
}

/**
 * In proxy mode the connection to Atlas must stay TLS-encrypted end to end (the proxy then only relays
 * encrypted bytes). A connection string that turns TLS off is refused. Returns a problem, or null.
 */
export function proxyUriProblem(uri: string): string | null {
  if (/[?&](tls|ssl)=false\b/i.test(uri)) return "MONGODB_URI turns TLS off (tls=false / ssl=false); that is not allowed with the proxy";
  if (/[?&]tlsInsecure=true\b|[?&]tlsAllowInvalid(Certificates|Hostnames)=true\b/i.test(uri)) {
    return "MONGODB_URI disables TLS certificate checks; that is not allowed with the proxy";
  }
  if (/[?&]proxy(Host|Port|Username|Password)=/i.test(uri)) return "put the proxy settings in MONGODB_PROXY_* variables, not in MONGODB_URI";
  return null;
}
