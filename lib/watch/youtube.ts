/**
 * YouTube links → video id. Shared by the browser and the server. No network calls here.
 *
 * Accepted: youtube.com/watch?v=ID, m./music. subdomains, youtu.be/ID, youtube.com/shorts/ID,
 * /embed/ID, /live/ID, youtube-nocookie.com/embed/ID. A video id is 11 characters: A-Z a-z 0-9 _ -
 */

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"]);

export type ParsedVideo = { ok: true; videoId: string; start: number } | { ok: false; error: string };

export const BAD_LINK = "This does not look like a YouTube video link. Paste a link like https://www.youtube.com/watch?v=… or https://youtu.be/…";

/** "1m30s", "90", "90s" → 90 (the ?t= start time). */
function startSeconds(t: string | null): number {
  if (!t) return 0;
  if (/^\d+$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

export function parseYouTubeUrl(input: string): ParsedVideo {
  const raw = String(input ?? "").trim();
  if (!raw) return { ok: false, error: "Please paste a YouTube link first." };
  if (raw.length > 500) return { ok: false, error: BAD_LINK };
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, error: BAD_LINK };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: BAD_LINK };
  const host = url.hostname.toLowerCase();
  if (!host.includes(".")) return { ok: false, error: BAD_LINK };
  const parts = url.pathname.split("/").filter(Boolean);
  let id: string | null = null;

  if (host === "youtu.be" || host === "www.youtu.be") {
    id = parts[0] ?? null;
  } else if (HOSTS.has(host)) {
    if (parts[0] === "watch") id = url.searchParams.get("v");
    else if (["shorts", "embed", "live", "v", "e"].includes(parts[0] ?? "")) id = parts[1] ?? null;
    else if (parts.length === 0 && url.searchParams.get("v")) id = url.searchParams.get("v");
    else if (parts[0] === "playlist") return { ok: false, error: "This is a playlist link. Please open one video and paste its link." };
    else if (parts[0]?.startsWith("@") || parts[0] === "channel" || parts[0] === "c" || parts[0] === "user") {
      return { ok: false, error: "This is a channel link. Please open one video and paste its link." };
    }
  } else {
    return { ok: false, error: "Only YouTube links work here (youtube.com or youtu.be)." };
  }

  if (!id || !ID.test(id)) return { ok: false, error: BAD_LINK };
  return { ok: true, videoId: id, start: startSeconds(url.searchParams.get("t") ?? url.searchParams.get("start")) };
}

export function isVideoId(id: string) {
  return typeof id === "string" && ID.test(id);
}

export function watchUrl(videoId: string) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** YouTube IFrame player error codes → a clear message. */
export function playerErrorMessage(code: number): string {
  if (code === 101 || code === 150 || code === 153) {
    return "The owner of this video does not allow it to be played on other websites. You can still watch it on YouTube and read the transcript here.";
  }
  if (code === 100) return "This video was not found. It may be private or removed.";
  if (code === 2) return "This video link is not valid.";
  if (code === 5) return "This video cannot play in this browser.";
  return "This video could not be played here.";
}
