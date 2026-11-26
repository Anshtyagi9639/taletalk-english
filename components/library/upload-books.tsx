"use client";

import { Check, CircleAlert, FileUp, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type DragEvent } from "react";
import { addUploadChapters, cancelUpload, finishUpload, startUpload } from "@/app/(app)/library/actions";
import { buttonVariants } from "@/components/ui/button";
import type { ChapterDraft } from "@/lib/books/types";
import { MAX_UPLOAD_BYTES, uploadExt } from "@/lib/books/upload-types";
import { cn } from "@/lib/utils";

type Item = {
  id: string;
  file: File;
  state: "waiting" | "uploading" | "reading" | "done" | "error";
  progress: number; // 0-100 while saving the chapters
  error?: string;
  bookId?: string;
  chapters?: number;
};

const ACCEPT = ".pdf,.epub,.docx,.txt";

function sizeText(bytes: number) {
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** One request carries at most this much text (the server accepts 2 MB per Server Action). */
const PART_CHARS = 500_000;

/** Groups chapters into parts small enough for one request. */
function toParts(chapters: ChapterDraft[]) {
  const parts: { first: number; chapters: { title: string; content: string }[] }[] = [];
  let size = 0;
  chapters.forEach((c, i) => {
    const last = parts[parts.length - 1];
    const len = c.content.length + c.title.length;
    if (!last || size + len > PART_CHARS || last.chapters.length >= 100) {
      parts.push({ first: i + 1, chapters: [] });
      size = 0;
    }
    parts[parts.length - 1].chapters.push({ title: c.title, content: c.content });
    size += len;
  });
  return parts;
}

/** Text from the middle of the book (skips prefaces), for the level check on the server. */
function levelSample(chapters: ChapterDraft[]) {
  let sample = "";
  for (let i = Math.floor(chapters.length / 3); i < chapters.length && sample.length < 20000; i++) sample += `${chapters[i].content}\n\n`;
  return sample.slice(0, 20000);
}

/** A problem with a message that is safe to show (from our server or the file reader). */
class UploadError extends Error {}

/** Tries a request twice (a short internet drop should not lose the whole book). */
async function twice<T extends { ok: boolean }>(run: () => Promise<T>): Promise<T> {
  try {
    const first = await run();
    if (first.ok) return first;
  } catch {
    // try again below
  }
  return run();
}

/** "Upload my own books": drag & drop or choose files (PDF, EPUB, DOCX, TXT). */
export function UploadBooks() {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const busy = useRef(false);
  const queue = useRef<Item[]>([]);

  const patch = (id: string, p: Partial<Item>) => setItems((list) => list.map((i) => (i.id === id ? { ...i, ...p } : i)));

  function addFiles(files: FileList | File[]) {
    const fresh: Item[] = [...files].map((file) => {
      const base: Item = { id: crypto.randomUUID(), file, state: "waiting", progress: 0 };
      if (!uploadExt(file.name)) return { ...base, state: "error", error: "Please choose a PDF, EPUB, DOCX or TXT file." };
      if (file.size === 0) return { ...base, state: "error", error: "This file is empty." };
      if (file.size > MAX_UPLOAD_BYTES) return { ...base, state: "error", error: "This file is too big (max 50 MB)." };
      return base;
    });
    setItems((list) => [...fresh, ...list]);
    queue.current.push(...fresh.filter((i) => i.state === "waiting"));
    void runQueue();
  }

  /**
   * One file at a time: read the file HERE (in the browser) → send only the text, in parts.
   * The original file never leaves the device.
   */
  async function runQueue() {
    if (busy.current) return;
    busy.current = true;
    let addedAny = false;
    while (queue.current.length > 0) {
      const item = queue.current.shift()!;
      let bookId: string | null = null;
      try {
        patch(item.id, { state: "reading" });
        // The parsers (PDF, EPUB, DOCX) load only when needed.
        const { parseBookFile } = await import("@/lib/books/parse");
        const book = await parseBookFile(new Uint8Array(await item.file.arrayBuffer()), item.file.name);

        patch(item.id, { state: "uploading", progress: 0 });
        const started = await twice(() =>
          startUpload({ title: book.title, author: book.author, chapterCount: book.chapters.length, levelSample: levelSample(book.chapters) }),
        );
        if (!started.ok) throw new UploadError(started.error);
        bookId = started.bookId;

        const parts = toParts(book.chapters);
        for (let i = 0; i < parts.length; i++) {
          const sent = await twice(() => addUploadChapters(started.bookId, parts[i].first, parts[i].chapters));
          if (!sent.ok) throw new UploadError(sent.error);
          patch(item.id, { progress: Math.round(((i + 1) / parts.length) * 100) });
        }

        const result = await twice(() => finishUpload(started.bookId));
        if (!result.ok) throw new UploadError(result.error);
        bookId = null;
        patch(item.id, { state: "done", bookId: result.bookId, chapters: result.chapters });
        addedAny = true;
      } catch (err) {
        if (bookId) void cancelUpload(bookId).catch(() => {}); // remove the half-saved book
        const safe = err instanceof UploadError || (err instanceof Error && err.name === "ParseError");
        if (!safe) console.error("upload failed:", err);
        const fallback = navigator.onLine ? "Sorry, we could not read this file. Please try again." : "The upload failed. Please check your internet.";
        patch(item.id, { state: "error", error: safe ? (err as Error).message : fallback });
      }
    }
    busy.current = false;
    if (addedAny) router.refresh();
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  }

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed p-6 text-center transition",
          dragging ? "border-primary bg-primary/5" : "hover:bg-muted/50",
        )}
      >
        <FileUp className="size-8 text-muted-foreground" aria-hidden />
        <span className="text-base font-medium">Drop files here, or tap to choose</span>
        <span className="text-sm text-muted-foreground">PDF, EPUB, DOCX, TXT · up to 50 MB each · many at once</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) addFiles(e.target.files);
          e.target.value = ""; // allow choosing the same file again
        }}
      />

      {items.length > 0 && (
        <ul className="divide-y overflow-hidden rounded-card bg-card shadow-soft ring-1 ring-border">
          {items.map((i) => (
            <li key={i.id} className="space-y-1.5 p-3">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-medium">{i.file.name}</p>
                  <p className="text-sm text-muted-foreground">
                    {sizeText(i.file.size)} ·{" "}
                    {i.state === "waiting" && "Waiting…"}
                    {i.state === "uploading" && `Saving ${i.progress}%`}
                    {i.state === "reading" && "Reading the book…"}
                    {i.state === "done" && `Added · ${i.chapters} chapters`}
                    {i.state === "error" && "Could not add"}
                  </p>
                </div>
                {(i.state === "uploading" || i.state === "reading") && (
                  <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
                )}
                {i.state === "done" && i.bookId && (
                  <Link href={`/library/${i.bookId}`} className={cn(buttonVariants({ variant: "outline" }), "h-9")}>
                    <Check className="text-success" /> Open
                  </Link>
                )}
                {i.state === "error" && <CircleAlert className="size-5 text-destructive" aria-hidden />}
              </div>
              {i.state === "uploading" && (
                <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={i.progress} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${i.progress}%` }} />
                </div>
              )}
              {i.state === "error" && <p className="text-sm text-destructive">{i.error}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
