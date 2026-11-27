/**
 * SOCKS5 proxy settings for the MongoDB connection (Vercel → fixed-IP proxy → Atlas).
 * Pure (Node built-ins only): used by lib/db/mongo.ts, scripts/db-diagnose.mjs and the tests.
 *
 * Policy (MONGODB_PROXY_MODE):
 *   auto (default) → the proxy is REQUIRED on Vercel (VERCEL=1) and optional elsewhere (local development).
 *   required       → the proxy is required everywhere.
 *   off            → never use the proxy (direct connection; only for local / special setups).
 * When the proxy is required:
 *   - no MONGODB_PROXY_* settings → "invalid" (the app refuses to connect; NEVER a direct fallback);
 *   - TLS to the proxy is required too (MONGODB_PROXY_TLS_CA), so the SOCKS5 login is never sent in clear text.
 * Some values set / a value invalid → "invalid". Problems name the setting, never its value.
 *
 * TLS to the proxy (the app's in-process bridge, lib/db/proxy-bridge.ts, does this):
 *   MONGODB_PROXY_TLS_CA          the CA certificate that signed the proxy's certificate (PEM, or base64 of the PEM)
 *   MONGODB_PROXY_TLS_SERVERNAME  optional: the name / IP in the proxy's certificate (default: MONGODB_PROXY_HOST)
 *   MONGODB_PROXY_TLS_CERT + _KEY optional pair: a client certificate for mutual TLS (PEM or base64 of the PEM)
 */

import { createPrivateKey, X509Certificate, type KeyObject } from "node:crypto";

export const PROXY_VARS =["MONGODB_PROXY_HOST", "MONGODB_PROXY_PORT", "MONGODB_PROXY_USERNAME", "MONGODB_PROXY_PASSWORD"] as const;
export const PROXY_TLS_VARS = ["MONGODB_PROXY_TLS_CA", "MONGODB_PROXY_TLS_SERVERNAME", "MONGODB_PROXY_TLS_CERT", "MONGODB_PROXY_TLS_KEY"] as const;

export type ProxyTls = { ca: string; servername: string; cert: string | null; key: string | null };

export type ProxyConfig =
  | { mode: "direct" }
  | { mode: "proxy"; host: string; port: number; username: string; password: string; tls: ProxyTls | null; required: boolean }
  | { mode: "invalid"; problem: string };

type Env = Record<string, string | undefined>;

/** IPv4, a bracket-less IPv6 address, or a DNS host name. No scheme, path, port, user or spaces. */
export function validProxyHost(h: string): boolean {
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

/** A PEM value given directly or as base64 (handy for one-line environment variables). Null if not a PEM of `kind`. */
export function readPem(value: string, kind: "CERTIFICATE" | "PRIVATE KEY"): string | null {
  let v = value.trim().replace(/\\n/g, "\n");
  if (!v.includes("-----BEGIN")) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(v)) return null;
    try {
      v = Buffer.from(v.replace(/\s+/g, ""), "base64").toString("utf8").trim();
    } catch {
      return null;
    }
  }
  if (v.length > 32_768) return null;
  const re = kind === "CERTIFICATE" ? /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/ : /-----BEGIN ([A-Z]+ )?PRIVATE KEY-----[\s\S]+?-----END ([A-Z]+ )?PRIVATE KEY-----/;
  return re.test(v) ? v : null;
}

const CERT_BLOCKS = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Every certificate block in `pem`, really parsed (not just "looks like PEM"). Null if any block is broken. */
function parseCerts(pem: string): X509Certificate[] | null {
  const blocks = pem.match(CERT_BLOCKS);
  if (!blocks) return null;
  try {
    return blocks.map((b) => new X509Certificate(b));
  } catch {
    return null;
  }
}

/**
 * Parses the TLS material with Node's crypto (so a broken value fails HERE as "invalid settings", never later as a
 * crash): the CA must be real CA certificate(s); the client key must be an UNENCRYPTED private key that matches the
 * client certificate. Returns a safe problem (setting names only) or null. Dates are checked by the TLS handshake.
 */
export function tlsMaterialProblem(ca: string, cert: string | null, key: string | null): string | null {
  const cas = parseCerts(ca);
  if (!cas) return "MONGODB_PROXY_TLS_CA could not be read as a certificate (broken PEM / base64)";
  if (!cas.every((c) => c.ca)) return "MONGODB_PROXY_TLS_CA must be the CA certificate (basicConstraints CA:TRUE), not the proxy's own certificate";
  if (!cert || !key) return null;
  const certs = parseCerts(cert);
  if (!certs) return "MONGODB_PROXY_TLS_CERT could not be read as a certificate (broken PEM / base64)";
  if (/ENCRYPTED/.test(key)) return "MONGODB_PROXY_TLS_KEY is encrypted with a passphrase; export it without one (openssl pkey -in client.key -out client-plain.key)";
  let keyObject: KeyObject;
  try {
    keyObject = createPrivateKey({ key });
  } catch {
    return "MONGODB_PROXY_TLS_KEY could not be read as a private key (broken PEM / base64)";
  }
  if (keyObject.type !== "private") return "MONGODB_PROXY_TLS_KEY must be a private key";
  if (!certs[0].checkPrivateKey(keyObject)) return "MONGODB_PROXY_TLS_CERT and MONGODB_PROXY_TLS_KEY do not belong together (different key pair)";
  return null;
}

/** proxyConfig() runs on every request: parse the same PEM values only once. */
let tlsCheckMemo: { input: string; problem: string | null } | null = null;
function cachedTlsProblem(ca: string, cert: string | null, key: string | null): string | null {
  const input = `${ca}\0${cert ?? ""}\0${key ?? ""}`;
  if (tlsCheckMemo?.input !== input) tlsCheckMemo = { input, problem: tlsMaterialProblem(ca, cert, key) };
  return tlsCheckMemo.problem;
}

export function proxyConfig(env: Env): ProxyConfig {
  const policy = (env.MONGODB_PROXY_MODE ?? "").trim().toLowerCase() || "auto";
  if (!["auto", "required", "off"].includes(policy)) {
    return { mode: "invalid", problem: "MONGODB_PROXY_MODE must be auto, required or off" };
  }
  const onVercel = env.VERCEL === "1";
  const required = policy === "required" || (policy === "auto" && onVercel);
  if (policy === "off") return { mode: "direct" };

  const raw = Object.fromEntries(PROXY_VARS.map((k) => [k, env[k]?.trim() ?? ""])) as Record<(typeof PROXY_VARS)[number], string>;
  const set = PROXY_VARS.filter((k) => raw[k] !== "");
  if (set.length === 0) {
    if (required) {
      return {
        mode: "invalid",
        problem: `a proxy is required ${onVercel && policy === "auto" ? "on Vercel" : "(MONGODB_PROXY_MODE=required)"} but the MONGODB_PROXY_* settings are not set; refusing to connect directly`,
      };
    }
    return { mode: "direct" };
  }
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

  // TLS to the proxy.
  const caRaw = env.MONGODB_PROXY_TLS_CA?.trim() ?? "";
  const certRaw = env.MONGODB_PROXY_TLS_CERT?.trim() ?? "";
  const keyRaw = env.MONGODB_PROXY_TLS_KEY?.trim() ?? "";
  const servernameRaw = env.MONGODB_PROXY_TLS_SERVERNAME?.trim() ?? "";
  let tls: ProxyTls | null = null;
  if (!caRaw) {
    if (required) return { mode: "invalid", problem: "TLS to the proxy is required here: set MONGODB_PROXY_TLS_CA (the CA certificate of the proxy)" };
    if (certRaw || keyRaw || servernameRaw) return { mode: "invalid", problem: "MONGODB_PROXY_TLS_CERT / _KEY / _SERVERNAME need MONGODB_PROXY_TLS_CA" };
  } else {
    const ca = readPem(caRaw, "CERTIFICATE");
    if (!ca) return { mode: "invalid", problem: "MONGODB_PROXY_TLS_CA must be a PEM certificate (or the base64 of one)" };
    if (Boolean(certRaw) !== Boolean(keyRaw)) {
      return { mode: "invalid", problem: "set MONGODB_PROXY_TLS_CERT and MONGODB_PROXY_TLS_KEY together (client certificate), or neither" };
    }
    const cert = certRaw ? readPem(certRaw, "CERTIFICATE") : null;
    const key = keyRaw ? readPem(keyRaw, "PRIVATE KEY") : null;
    if (certRaw && !cert) return { mode: "invalid", problem: "MONGODB_PROXY_TLS_CERT must be a PEM certificate (or the base64 of one)" };
    if (keyRaw && !key) return { mode: "invalid", problem: "MONGODB_PROXY_TLS_KEY must be a PEM private key (or the base64 of one)" };
    if (servernameRaw && !validProxyHost(servernameRaw)) {
      return { mode: "invalid", problem: "MONGODB_PROXY_TLS_SERVERNAME must be a plain host name or IP address" };
    }
    const material = cachedTlsProblem(ca, cert, key);
    if (material) return { mode: "invalid", problem: material };
    tls ={ ca, servername: servernameRaw || raw.MONGODB_PROXY_HOST, cert, key };
  }

  return {
    mode: "proxy",
    host: raw.MONGODB_PROXY_HOST,
    port: Number(raw.MONGODB_PROXY_PORT),
    username: raw.MONGODB_PROXY_USERNAME,
    password: raw.MONGODB_PROXY_PASSWORD,
    tls,
    required,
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

/** The Atlas servers the proxy may reach: from the connection string (SRV name, or the host list). */
export function uriTargets(uri: string): { srv: string | null; hosts: { host: string; port: number }[] } {
  const m = uri.match(/^(mongodb(?:\+srv)?):\/\/(?:[^@/]*@)?([^/?]+)/i);
  if (!m) return { srv: null, hosts: [] };
  if (m[1].toLowerCase() === "mongodb+srv") return { srv: m[2].toLowerCase(), hosts: [] };
  return {
    srv: null,
    hosts: m[2].split(",").map((h) => {
      const [host, port] = h.split(":");
      return { host: host.toLowerCase(), port: Number(port ?? 27017) };
    }),
  };
}
