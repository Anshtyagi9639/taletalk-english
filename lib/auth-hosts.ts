/**
 * Which hosts may serve TaleTalk's login (Better Auth). Better Auth turns every allowed host into a
 * TRUSTED ORIGIN for its CSRF check, so this list must contain only OUR hosts — never a wildcard like
 * "*.vercel.app" (anyone can create a site there).
 *
 * Sources, all read from server environment variables (never from the request):
 * 1. BETTER_AUTH_URL — the production site, e.g. https://taletalk-english.vercel.app (https only).
 * 2. BETTER_AUTH_HOSTS — extra exact host names, comma separated, e.g. "taletalk-english-git-dev-me.vercel.app".
 *    No wildcards, no schemes, no paths.
 * 3. Vercel Preview deployments: VERCEL_URL / VERCEL_BRANCH_URL are trusted ONLY when Vercel says this is a
 *    preview (VERCEL=1, VERCEL_ENV=preview) AND the host has the shape of THIS project's preview URLs:
 *    "<BETTER_AUTH_VERCEL_PROJECT>-<something>-<BETTER_AUTH_VERCEL_TEAM>.vercel.app". Without both
 *    settings no preview host is trusted automatically (list them in BETTER_AUTH_HOSTS instead).
 * 4. localhost / 127.0.0.1 (any port) — only when NOT running on Vercel (local `next dev` / `next start`).
 *
 * Pure function (no imports), so it is unit-tested in scripts/test-auth-hosts-unit.mjs.
 */

type Env = Record<string, string | undefined>;

export type AuthHosts = {
  /** Exact hosts (plus "localhost:*" style entries off Vercel). Empty = login is not configured. */
  hosts: string[];
  /** The production origin (from BETTER_AUTH_URL), used when the request host is not in the list. */
  fallback: string | null;
  /** Settings that were ignored, with the reason (safe to log: no secrets). */
  ignored: string[];
};

/** DNS labels: letters, digits, hyphens (not at the ends), 1-63 chars. */
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** Domains that are shared by many owners: a bare one is never "our" host. */
const SHARED_SUFFIXES = new Set(["vercel.app", "now.sh", "vercel.sh", "netlify.app", "github.io", "pages.dev"]);

/** A real, exact host name ("app.example.com"), lowercase, no port, no wildcard. Null if not valid. */
export function cleanHost(input: string | undefined | null): string | null {
  const h = String(input ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return null;
  if (/[^a-z0-9.-]/.test(h)) return null; // rejects "*", "?", ":", "/", "@", spaces, schemes
  const labels = h.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  if (/^\d+$/.test(labels.at(-1)!)) return null; // bare IP addresses are not allowed here
  if (SHARED_SUFFIXES.has(h)) return null;
  return h;
}

/** BETTER_AUTH_URL → its origin + host. https only (http only for localhost when not on Vercel). */
export function cleanSiteUrl(input: string | undefined, onVercel: boolean): { origin: string; host: string } | null {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol === "http:" && local && !onVercel) return { origin: url.origin, host: url.host };
  if (url.protocol !== "https:" || url.port) return null;
  const host = cleanHost(url.hostname);
  return host ? { origin: `https://${host}`, host } : null;
}

/** "taletalk-english" / "my-team-projects" style slugs (Vercel project and team names). */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/** True when `host` is one of THIS project's Vercel preview hosts: <project>-<id>-<team>.vercel.app */
export function isProjectPreviewHost(host: string, project: string, team: string): boolean {
  if (!SLUG.test(project) || !SLUG.test(team)) return false;
  const h = cleanHost(host);
  if (!h || !h.endsWith(".vercel.app")) return false;
  const sub = h.slice(0, -".vercel.app".length);
  if (sub.includes(".")) return false; // one label only
  const prefix = `${project}-`;
  const suffix = `-${team}`;
  if (!sub.startsWith(prefix) || !sub.endsWith(suffix)) return false;
  const middle = sub.slice(prefix.length, sub.length - suffix.length);
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(middle); // the deployment id or "git-<branch>"
}

export function authHosts(env: Env): AuthHosts {
  const onVercel = env.VERCEL === "1";
  const hosts: string[] = [];
  const ignored: string[] = [];
  const add = (h: string) => !hosts.includes(h) && hosts.push(h);

  // 1. Production site.
  let fallback: string | null = null;
  if (env.BETTER_AUTH_URL?.trim()) {
    const site = cleanSiteUrl(env.BETTER_AUTH_URL, onVercel);
    if (site) {
      fallback = site.origin;
      add(site.host);
    } else ignored.push("BETTER_AUTH_URL (must be a plain https:// site address, like https://taletalk-english.vercel.app)");
  }

  // 2. Explicit extra hosts.
  for (const entry of (env.BETTER_AUTH_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const h = cleanHost(entry);
    if (h) add(h);
    else ignored.push(`BETTER_AUTH_HOSTS entry "${entry.slice(0, 60)}" (exact host names only: no *, no https://, no paths)`);
  }

  // 3. This preview deployment (only when it really is this project's preview).
  if (onVercel && env.VERCEL_ENV === "preview") {
    const project = env.BETTER_AUTH_VERCEL_PROJECT?.trim().toLowerCase() ?? "";
    const team = env.BETTER_AUTH_VERCEL_TEAM?.trim().toLowerCase() ?? "";
    for (const name of ["VERCEL_URL", "VERCEL_BRANCH_URL"] as const) {
      const value = env[name]?.trim().toLowerCase();
      if (!value) continue;
      if (project && team && isProjectPreviewHost(value, project, team)) add(value);
      else ignored.push(`${name} (not trusted: set BETTER_AUTH_VERCEL_PROJECT and BETTER_AUTH_VERCEL_TEAM to this project's names, or list the host in BETTER_AUTH_HOSTS)`);
    }
  }

  // 4. Local development / local production test.
  if (!onVercel) {
    add("localhost:*");
    add("127.0.0.1:*");
  }

  return { hosts, fallback, ignored };
}
