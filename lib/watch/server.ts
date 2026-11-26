import "server-only";

/**
 * Official YouTube APIs only (no scraping, no private endpoints).
 *
 * 1. Video info (optional, needs YOUTUBE_API_KEY): YouTube Data API `videos.list`
 *    → title, channel, "can it be embedded?", "does it have captions?". Free quota (10,000 units a day; 1 per call).
 * 2. "Import my own captions" (optional, needs GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET): Google sign-in with the
 *    youtube.force-ssl scope → `captions.list` + `captions.download`. YouTube allows this only for videos the
 *    signed-in account owns (or manages); for other videos it answers 403. The access token is kept on the
 *    server for at most 1 hour and is never sent to the browser.
 *
 * YouTube does NOT offer an official way to read the captions of other people's videos, so the main way is:
 * the learner pastes the transcript or uploads a TXT / VTT / SRT file.
 */

const API = "https://www.googleapis.com/youtube/v3";
const TIMEOUT = 8_000;

export type VideoInfo = {
  /** false = no YOUTUBE_API_KEY (info unknown; the player still works). */
  checked: boolean;
  found: boolean;
  title: string | null;
  channel: string | null;
  /** null = unknown. */
  embeddable: boolean | null;
  hasCaptions: boolean | null;
  language: string | null;
};

const UNKNOWN: VideoInfo = { checked: false, found: true, title: null, channel: null, embeddable: null, hasCaptions: null, language: null };

export async function fetchVideoInfo(videoId: string): Promise<VideoInfo> {
  const key = process.env.YOUTUBE_API_KEY?.trim();
  if (!key) return UNKNOWN;
  const url = `${API}/videos?part=snippet,status,contentDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), cache: "no-store" });
    if (!res.ok) {
      console.error(`[youtube] videos.list HTTP ${res.status}`); // never log the URL (it has the key)
      return UNKNOWN;
    }
    const data = (await res.json()) as {
      items?: {
        snippet?: { title?: string; channelTitle?: string; defaultAudioLanguage?: string; defaultLanguage?: string };
        status?: { embeddable?: boolean; privacyStatus?: string };
        contentDetails?: { caption?: string };
      }[];
    };
    const v = data.items?.[0];
    if (!v) return { ...UNKNOWN, checked: true, found: false };
    return {
      checked: true,
      found: true,
      title: v.snippet?.title?.slice(0, 300) ?? null,
      channel: v.snippet?.channelTitle?.slice(0, 120) ?? null,
      embeddable: typeof v.status?.embeddable === "boolean" ? v.status.embeddable : null,
      hasCaptions: v.contentDetails?.caption === "true" ? true : v.contentDetails?.caption === "false" ? false : null,
      language: v.snippet?.defaultAudioLanguage ?? v.snippet?.defaultLanguage ?? null,
    };
  } catch (err) {
    console.error("[youtube] videos.list failed:", err instanceof Error ? err.name : "error");
    return UNKNOWN;
  }
}

// ---------------------------------------------------------------------------
// Google sign-in for "import my own captions" (optional)
// ---------------------------------------------------------------------------

export const YT_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

export function ownerImportConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

export type CaptionTrack = { id: string; language: string; name: string; kind: string };

export class OwnerCaptionError extends Error {}

async function google(path: string, token: string) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT), cache: "no-store" });
  if (res.status === 401) throw new OwnerCaptionError("Your YouTube sign-in has expired. Please connect again.");
  if (res.status === 403) {
    throw new OwnerCaptionError("YouTube only lets the owner of a video download its captions. Paste the transcript or upload a caption file instead.");
  }
  if (res.status === 404) throw new OwnerCaptionError("YouTube did not find captions for this video.");
  if (!res.ok) throw new OwnerCaptionError("YouTube is not answering right now. Please try again later.");
  return res;
}

export async function listCaptionTracks(videoId: string, token: string): Promise<CaptionTrack[]> {
  const res = await google(`/captions?part=snippet&videoId=${encodeURIComponent(videoId)}`, token);
  const data = (await res.json()) as { items?: { id: string; snippet?: { language?: string; name?: string; trackKind?: string } }[] };
  return (data.items ?? []).map((t) => ({
    id: t.id,
    language: t.snippet?.language ?? "",
    name: t.snippet?.name ?? "",
    kind: t.snippet?.trackKind ?? "",
  }));
}

/** One caption track as WebVTT text. */
export async function downloadCaptionTrack(trackId: string, token: string): Promise<string> {
  const res = await google(`/captions/${encodeURIComponent(trackId)}?tfmt=vtt`, token);
  const text = await res.text();
  return text.slice(0, 1_000_000);
}
