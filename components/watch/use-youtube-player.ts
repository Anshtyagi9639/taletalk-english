"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { playerErrorMessage } from "@/lib/watch/youtube";

/**
 * The official YouTube IFrame Player API (privacy-enhanced youtube-nocookie.com host).
 * We never download the video: YouTube plays it inside its own frame.
 */

type YTPlayer = {
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  playVideo(): void;
  pauseVideo(): void;
  getCurrentTime(): number;
  destroy(): void;
};
type YTNamespace = {
  Player: new (
    el: HTMLElement,
    opts: {
      host?: string;
      videoId: string;
      width?: string;
      height?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: () => void;
        onError?: (e: { data: number }) => void;
        onStateChange?: (e: { data: number }) => void;
      };
    },
  ) => YTPlayer;
};
declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<void> | null = null;

function loadApi(): Promise<void> {
  if (window.YT?.Player) return Promise.resolve();
  apiPromise ??= new Promise<void>((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve();
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.async = true;
    s.onerror = () => {
      apiPromise = null;
      reject(new Error("YouTube player script failed to load"));
    };
    document.head.appendChild(s);
    setTimeout(() => reject(new Error("timeout")), 20_000);
  }).catch((err) => {
    apiPromise = null;
    throw err;
  });
  return apiPromise;
}

export type PlayerStatus = "idle" | "loading" | "ready" | "error";

export function useYouTubePlayer(videoId: string | null, start = 0) {
  const boxRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  const [status, setStatus] = useState<PlayerStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);

  useEffect(() => {
    const box = boxRef.current;
    if (!videoId || !box) return;
    let cancelled = false;
    // YouTube replaces this element with its iframe; React never touches it.
    const el = document.createElement("div");
    box.replaceChildren(el);
    const t = setTimeout(() => {
      setStatus("loading");
      setError(null);
      setTime(start);
    }, 0);

    loadApi()
      .then(() => {
        if (cancelled || !window.YT) return;
        playerRef.current = new window.YT.Player(el, {
          host: "https://www.youtube-nocookie.com",
          videoId,
          width: "100%",
          height: "100%",
          playerVars: { playsinline: 1, rel: 0, start: Math.floor(start), origin: window.location.origin },
          events: {
            onReady: () => !cancelled && setStatus("ready"),
            onError: (e) => {
              if (cancelled) return;
              setStatus("error");
              setError(playerErrorMessage(e.data));
            },
            onStateChange: (e) => !cancelled && setPlaying(e.data === 1),
          },
        });
      })
      .catch(() => {
        if (cancelled) return;
        setStatus("error");
        setError("The YouTube player could not load. Check your internet, or allow youtube.com if you use a blocker.");
      });

    return () => {
      cancelled = true;
      clearTimeout(t);
      try {
        playerRef.current?.destroy();
      } catch {
        // already gone
      }
      playerRef.current = null;
      box.replaceChildren();
    };
  }, [videoId, start]);

  // While playing: read the time 3 times a second (for the highlighted line).
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      try {
        setTime(playerRef.current?.getCurrentTime() ?? 0);
      } catch {
        // player not ready
      }
    }, 330);
    return () => clearInterval(timer);
  }, [playing]);

  /** Jump to `seconds` and play. */
  const seek = useCallback((seconds: number) => {
    const p = playerRef.current;
    if (!p) return false;
    try {
      p.seekTo(seconds, true);
      p.playVideo();
      setTime(seconds);
      return true;
    } catch {
      return false;
    }
  }, []);

  return { boxRef, status, error, playing, time, seek };
}
