"use client";

import { ExternalLink, FileUp, Info, Loader2, Pencil, PlaySquare, Save, Trash2, MonitorPlay } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  deleteWatchItem,
  getVideoInfo,
  importOwnerCaption,
  listOwnerCaptions,
  renameWatchItem,
  saveWatchItem,
} from "@/app/(app)/reader/watch/actions";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import type { QuizQuestion } from "@/lib/quiz";
import type { WatchSource, WatchSummary } from "@/lib/watch/queries";
import type { CaptionTrack, VideoInfo } from "@/lib/watch/server";
import { parseTranscript, TranscriptError, type Cue, type Transcript } from "@/lib/watch/transcript";
import { parseYouTubeUrl, watchUrl } from "@/lib/watch/youtube";
import { TranscriptView } from "./transcript-view";
import { useYouTubePlayer } from "./use-youtube-player";
import { WatchTools } from "./watch-tools";

export type SavedWatch = {
  id: string;
  video_id: string;
  title: string;
  cues: Cue[];
  timed: boolean;
  summary: WatchSummary | null;
  quiz: QuizQuestion[] | null;
};

type Imported = { raw: string; fileName: string; source: WatchSource; parsed: Transcript };

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export function WatchReader(props: { saved: SavedWatch | null; initialVideoId: string | null; youtubeStatus: string | null }) {
  const router = useRouter();
  const saved = props.saved;
  const [url, setUrl] = useState(saved ? watchUrl(saved.video_id) : props.initialVideoId ? watchUrl(props.initialVideoId) : "");
  const [video, setVideo] = useState<{ id: string; start: number } | null>(
    saved ? { id: saved.video_id, start: 0 } : props.initialVideoId ? { id: props.initialVideoId, start: 0 } : null,
  );
  const [urlError, setUrlError] = useState<string | null>(null);
  const [info, setInfo] = useState<{ info: VideoInfo; ownerImport: boolean; savedId: string | null } | null>(null);
  const [imported, setImported] = useState<Imported | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [title, setTitle] = useState(saved?.title ?? "");
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState<null | "info" | "save" | "delete" | "rename">(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ text: string; sentence: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const blocked = info?.info.embeddable === false;
  const { boxRef, status: playerStatus, error: playerError, time: playerTime, seek } = useYouTubePlayer(video && !blocked ? video.id : null, video?.start ?? 0);

  // Video info (title, captions, embeddable) when a video is chosen.
  const infoFor = useRef<string | null>(null);
  useEffect(() => {
    if (!video || infoFor.current === video.id) return;
    infoFor.current = video.id;
    const t = setTimeout(() => setBusy("info"), 0);
    void getVideoInfo(video.id).then((res) => {
      clearTimeout(t);
      setBusy((b) => (b === "info" ? null : b));
      if (!res.ok) return setError(res.error);
      setInfo(res);
      if (res.info.title) setTitle((cur) => cur || res.info.title!);
    });
    return () => clearTimeout(t);
  }, [video]);

  function onLoad(e: FormEvent) {
    e.preventDefault();
    const r = parseYouTubeUrl(url);
    if (!r.ok) {
      setUrlError(r.error);
      return;
    }
    setUrlError(null);
    setError(null);
    if (saved && r.videoId !== saved.video_id) {
      router.push(`/reader/watch?v=${r.videoId}`); // another video: start fresh
      return;
    }
    setVideo({ id: r.videoId, start: r.start });
  }

  function acceptTranscript(raw: string, fileName: string, source: WatchSource) {
    setError(null);
    try {
      const parsed = parseTranscript(raw, fileName);
      setImported({ raw, fileName, source, parsed });
      setReplacing(false);
      setSelection(null);
    } catch (err) {
      setError(err instanceof TranscriptError ? err.message : "This transcript could not be read.");
    }
  }

  async function save() {
    if (!video || !imported) return;
    setBusy("save");
    setError(null);
    const res = await saveWatchItem({ videoId: video.id, title: title || info?.info.title || "", raw: imported.raw, fileName: imported.fileName, source: imported.source, language: "en" });
    setBusy(null);
    if (!res.ok) return setError(res.error);
    if (saved?.id === res.id) {
      setImported(null);
      router.refresh();
    } else router.push(`/reader/watch/${res.id}`);
  }

  async function rename() {
    if (!saved) return;
    setBusy("rename");
    const res = await renameWatchItem(saved.id, title);
    setBusy(null);
    if (res.ok) {
      setTitle(res.title);
      setRenaming(false);
      router.refresh();
    } else setError(res.error);
  }

  async function remove() {
    if (!saved) return;
    setBusy("delete");
    const res = await deleteWatchItem(saved.id);
    setBusy(null);
    if (res.ok) router.push("/reader/watch");
    else setError("Could not delete. Please try again.");
  }

  // What the transcript panel shows: a new import (preview) or the saved transcript.
  const cues = imported?.parsed.cues ?? (replacing ? null : (saved?.cues ?? null));
  const timed = imported ? imported.parsed.timed : Boolean(saved?.timed);
  const unsavedChanges = Boolean(imported);
  const showImport = Boolean(video) && (!cues || replacing);

  return (
    <div className="space-y-5">
      <form onSubmit={onLoad} className="flex flex-col gap-2 sm:flex-row" noValidate>
        <label className="min-w-0 flex-1">
          <span className="sr-only">YouTube video link</span>
          <input
            type="url"
            inputMode="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Paste a YouTube link, e.g. https://youtu.be/…"
            aria-invalid={urlError ? true : undefined}
            aria-describedby={urlError ? "url-error" : undefined}
            className="h-12 w-full rounded-xl border bg-card px-4 text-base shadow-soft outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          />
        </label>
        <Button type="submit" size="lg" className="h-12">
          <PlaySquare /> Load Video
        </Button>
      </form>
      {urlError && (
        <p id="url-error" role="alert" className="text-base text-destructive">
          {urlError}
        </p>
      )}

      {!video && (
        <div className="flex gap-3 rounded-card bg-card p-4 text-base shadow-soft ring-1 ring-border">
          <Info className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
          <p>
            Watch a YouTube video and read its words at the same time. Paste a link, then add the transcript: copy it from YouTube
            (<em>…more → Show transcript</em>), paste it here, or upload a <strong>TXT, VTT or SRT</strong> file.
          </p>
        </div>
      )}

      {video && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:items-start">
          {/* Left (or top on phones): video + title + tools */}
          <div className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
            {blocked ? (
              <div className="space-y-2 rounded-card bg-warm-soft p-4 text-base" role="alert">
                <p className="font-semibold">This video cannot be played inside TaleTalk.</p>
                <p>Its owner does not allow it on other websites. You can still watch it on YouTube and read the transcript here.</p>
                <a href={watchUrl(video.id)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-primary underline">
                  Watch on YouTube <ExternalLink className="size-4" />
                </a>
              </div>
            ) : (
              <div className="relative aspect-video overflow-hidden rounded-card bg-black shadow-soft">
                <div ref={boxRef} className="absolute inset-0 [&_iframe]:size-full" data-testid="player" />
                {playerStatus === "loading" && (
                  <div className="absolute inset-0 flex items-center justify-center text-white">
                    <Loader2 className="size-8 animate-spin" aria-label="Loading the video" />
                  </div>
                )}
                {playerStatus === "error" && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/85 p-4 text-center text-base text-white" role="alert">
                    <p>{playerError}</p>
                    <a href={watchUrl(video.id)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold underline">
                      Watch on YouTube <ExternalLink className="size-4" />
                    </a>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-2">
              {saved && !renaming ? (
                <div className="flex items-start gap-2">
                  <h2 className="min-w-0 flex-1 text-xl font-bold">{title}</h2>
                  <Button variant="ghost" size="icon" onClick={() => setRenaming(true)} aria-label="Rename">
                    <Pencil />
                  </Button>
                  {confirmDelete ? (
                    <span className="flex items-center gap-2 text-sm">
                      Delete?
                      <button type="button" onClick={() => void remove()} className="font-semibold text-destructive underline" disabled={busy === "delete"}>
                        Yes
                      </button>
                      <button type="button" onClick={() => setConfirmDelete(false)} className="underline">
                        No
                      </button>
                    </span>
                  ) : (
                    <Button variant="ghost" size="icon" onClick={() => setConfirmDelete(true)} aria-label="Delete from history">
                      <Trash2 />
                    </Button>
                  )}
                </div>
              ) : (
                (saved || cues) && (
                  <label className="block space-y-1">
                    <span className="text-sm font-semibold">Name</span>
                    <span className="flex gap-2">
                      <input
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        maxLength={200}
                        placeholder="Name for your history"
                        className="h-11 min-w-0 flex-1 rounded-xl border bg-card px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      />
                      {saved && (
                        <Button onClick={() => void rename()} disabled={busy === "rename"}>
                          {busy === "rename" && <Loader2 className="animate-spin" />} Rename
                        </Button>
                      )}
                    </span>
                  </label>
                )
              )}
              {info?.info.channel && <p className="text-sm text-muted-foreground">{info.info.channel}</p>}
              {info?.savedId && !saved && (
                <p className="text-sm">
                  You saved this video before.{" "}
                  <Link href={`/reader/watch/${info.savedId}`} className="font-semibold text-primary underline">
                    Open it
                  </Link>
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {cues && (unsavedChanges || !saved) && (
                  <Button onClick={() => void save()} disabled={busy === "save" || !imported}>
                    {busy === "save" ? <Loader2 className="animate-spin" /> : <Save />} {saved ? "Save new transcript" : "Save to history"}
                  </Button>
                )}
                {cues && !replacing && (
                  <Button variant="outline" onClick={() => setReplacing(true)}>
                    <FileUp /> {saved || imported ? "Replace transcript" : "Add transcript"}
                  </Button>
                )}
                {replacing && (saved || imported) && (
                  <Button variant="ghost" onClick={() => setReplacing(false)}>
                    Cancel
                  </Button>
                )}
              </div>
            </div>

            {error && (
              <p role="alert" className="rounded-xl bg-destructive-soft p-3 text-base text-destructive">
                {error}
              </p>
            )}

          </div>

          {/* Right (or under the video on phones): transcript */}
          <div className="min-w-0 space-y-4 lg:col-start-2 lg:row-span-2 lg:row-start-1">
            {showImport && (
              <ImportPanel
                videoId={video.id}
                info={info?.info ?? null}
                infoLoading={busy === "info"}
                ownerImport={Boolean(info?.ownerImport)}
                youtubeStatus={props.youtubeStatus}
                onTranscript={acceptTranscript}
              />
            )}
            {cues && !showImport && (
              <TranscriptView
                cues={cues}
                timed={timed}
                time={playerTime}
                canSeek={playerStatus === "ready"}
                onSeek={(s) => seek(s)}
                onPick={(text, sentence) => setSelection({ text, sentence })}
                fileTitle={title || "transcript"}
              />
            )}
          </div>

          {/* Learning tools: under the video on laptops, after the transcript on phones */}
          {cues && !showImport && (
            <div className="min-w-0 lg:col-start-1 lg:row-start-2">
              <WatchTools
                selection={selection}
                savedId={unsavedChanges ? null : (saved?.id ?? null)}
                initialSummary={saved?.summary ?? null}
                initialQuiz={saved?.quiz ?? null}
                onSaveFirst={() => void save()}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Add a transcript: paste, upload a TXT/VTT/SRT file, or (optional) import captions of MY OWN video. */
function ImportPanel(props: {
  videoId: string;
  info: VideoInfo | null;
  infoLoading: boolean;
  ownerImport: boolean;
  youtubeStatus: string | null;
  onTranscript: (raw: string, fileName: string, source: WatchSource) => void;
}) {
  const [tab, setTab] = useState<"paste" | "file" | "owner">(props.youtubeStatus === "connected" ? "owner" : "paste");
  const [text, setText] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [tracks, setTracks] = useState<CaptionTrack[] | null>(null);
  const [ownerBusy, setOwnerBusy] = useState(false);
  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [needConnect, setNeedConnect] = useState(props.youtubeStatus !== "connected");
  const info = props.info;

  async function onFile(file: File | undefined) {
    setFileError(null);
    if (!file) return;
    if (!/\.(txt|vtt|srt)$/i.test(file.name)) return setFileError("Please choose a TXT, VTT or SRT file.");
    if (file.size === 0) return setFileError("This file is empty.");
    if (file.size > MAX_FILE_BYTES) return setFileError("This file is too big (max 2 MB).");
    props.onTranscript(await file.text(), file.name, "file");
  }

  async function loadTracks() {
    setOwnerBusy(true);
    setOwnerError(null);
    const res = await listOwnerCaptions(props.videoId);
    setOwnerBusy(false);
    if (res.ok) setTracks(res.tracks);
    else {
      setOwnerError(res.error);
      if ("connect" in res && res.connect) setNeedConnect(true);
    }
  }
  async function importTrack(t: CaptionTrack) {
    setOwnerBusy(true);
    setOwnerError(null);
    const res = await importOwnerCaption(t.id);
    setOwnerBusy(false);
    if (res.ok) props.onTranscript(res.raw, `${t.language || "captions"}.vtt`, "owner");
    else setOwnerError(res.error);
  }

  return (
    <section aria-label="Add a transcript" className="space-y-4 rounded-card bg-card p-4 shadow-soft ring-1 ring-border sm:p-5">
      <h2 className="text-lg font-bold">Add the transcript</h2>
      <CaptionNote info={info} loading={props.infoLoading} />
      <div className="flex flex-wrap gap-2" role="tablist">
        <Chip selected={tab === "paste"} onClick={() => setTab("paste")} role="tab" aria-selected={tab === "paste"}>
          Paste text
        </Chip>
        <Chip selected={tab === "file"} onClick={() => setTab("file")} role="tab" aria-selected={tab === "file"}>
          Upload TXT / VTT / SRT
        </Chip>
        {props.ownerImport && (
          <Chip selected={tab === "owner"} onClick={() => setTab("owner")} role="tab" aria-selected={tab === "owner"} icon={<MonitorPlay />}>
            My own video
          </Chip>
        )}
      </div>

      {tab === "paste" && (
        <div className="space-y-2">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={8}
            aria-label="Transcript text"
            placeholder={"Paste the transcript here.\nTimes like “0:12” are understood, so the text can follow the video."}
            className="w-full rounded-xl border bg-background p-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          />
          <Button onClick={() => props.onTranscript(text, "pasted.txt", "paste")} disabled={!text.trim()}>
            Use this transcript
          </Button>
        </div>
      )}

      {tab === "file" && (
        <div className="space-y-2">
          <label className="flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed p-6 text-center hover:bg-muted/50">
            <FileUp className="size-7 text-muted-foreground" aria-hidden />
            <span className="text-base font-medium">Choose a transcript file</span>
            <span className="text-sm text-muted-foreground">TXT, VTT or SRT · up to 2 MB</span>
            <input type="file" accept=".txt,.vtt,.srt,text/plain,text/vtt" className="sr-only" aria-label="Transcript file" onChange={(e) => void onFile(e.target.files?.[0])} />
          </label>
          {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
        </div>
      )}

      {tab === "owner" && props.ownerImport && (
        <div className="space-y-3 text-base">
          <p className="text-muted-foreground">
            For videos on <strong>your own</strong> YouTube channel: sign in with Google, and we read your caption tracks with YouTube&apos;s official API.
            The sign-in is kept on our server for at most 1 hour.
          </p>
          {props.youtubeStatus === "failed" && <p className="text-sm text-destructive">The YouTube sign-in did not work. Please try again.</p>}
          {needConnect ? (
            <a href={`/api/youtube/connect?v=${props.videoId}`} className="inline-flex h-10 items-center gap-2 rounded-xl bg-primary px-4 font-semibold text-primary-foreground">
              <MonitorPlay className="size-5" /> Connect my YouTube account
            </a>
          ) : (
            <Button onClick={() => void loadTracks()} disabled={ownerBusy}>
              {ownerBusy && <Loader2 className="animate-spin" />} Find my caption tracks
            </Button>
          )}
          {tracks && (
            <ul className="space-y-2">
              {tracks.map((t) => (
                <li key={t.id}>
                  <Button variant="outline" onClick={() => void importTrack(t)} disabled={ownerBusy}>
                    {t.name || t.language || "Captions"} {t.language && `(${t.language})`} {t.kind === "asr" && "· auto"}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {ownerError && <p role="alert" className="text-sm text-destructive">{ownerError}</p>}
        </div>
      )}
    </section>
  );
}

/** Honest note about captions: YouTube's official API gives captions only to the video's owner. */
function CaptionNote({ info, loading }: { info: VideoInfo | null; loading: boolean }) {
  if (loading) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Checking the video…
      </p>
    );
  }
  const how = "On YouTube, open the video → “…more” under it → “Show transcript”, select the text, copy it and paste it here.";
  let text: string;
  if (info?.checked && !info.found) text = "YouTube did not find this video. It may be private or removed.";
  else if (info?.hasCaptions === true) text = `This video has captions on YouTube. YouTube lets only the video's owner download them with its official API, so we cannot load them by ourselves. ${how}`;
  else if (info?.hasCaptions === false) text = "This video has no captions on YouTube. If you have a transcript (TXT, VTT or SRT), paste or upload it.";
  else text = `We cannot load captions by ourselves (YouTube's official API gives them only to the video's owner). ${how}`;
  return (
    <p className="flex gap-2 rounded-xl bg-muted/60 p-3 text-sm" data-testid="caption-note">
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden /> {text}
    </p>
  );
}
