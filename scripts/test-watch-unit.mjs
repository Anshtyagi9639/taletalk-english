#!/usr/bin/env node
/**
 * Unit tests for Watch & Read helpers (no server, no database, no AI):
 *   node scripts/test-watch-unit.mjs
 * Loads lib/watch/*.ts with the TypeScript compiler that is already installed (no extra packages).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function load(file) {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("module", "exports", "require", js)(mod, mod.exports, require);
  return mod.exports;
}
const Y = load("lib/watch/youtube.ts");
const T = load("lib/watch/transcript.ts");

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL  ${name}\n      ${String(err.message).split("\n").slice(0, 4).join("\n      ")}`);
  }
}

// ---------------------------------------------------------------------------
// YouTube links
// ---------------------------------------------------------------------------
const ID = "dQw4w9WgXcQ";
test("links: watch, youtu.be, shorts, embed, live, mobile, music, nocookie, no https", () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}&list=PL123&index=2`,
    `https://youtu.be/${ID}`,
    `https://youtu.be/${ID}?si=abc`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}?feature=share`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}`,
    `https://www.youtube-nocookie.com/embed/${ID}`,
    `youtube.com/watch?v=${ID}`,
    `  https://www.youtube.com/watch?v=${ID}  `,
  ]) {
    const r = Y.parseYouTubeUrl(url);
    assert.equal(r.ok, true, url);
    assert.equal(r.videoId, ID, url);
  }
});
test("links: start time ?t=90, ?t=1m30s, youtu.be?t=", () => {
  assert.equal(Y.parseYouTubeUrl(`https://youtu.be/${ID}?t=90`).start, 90);
  assert.equal(Y.parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&t=1m30s`).start, 90);
  assert.equal(Y.parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}`).start, 0);
});
test("links: invalid and unsupported ones are refused with a clear message", () => {
  const bad = {
    "": /paste a YouTube link/i,
    "hello": /does not look like/i,
    "https://vimeo.com/12345": /Only YouTube/i,
    "https://www.youtube.com/watch?v=short": /does not look like/i,
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ<script>": /does not look like/i,
    "https://www.youtube.com/playlist?list=PL123": /playlist/i,
    "https://www.youtube.com/@somechannel": /channel/i,
    "https://evil.com/watch?v=dQw4w9WgXcQ": /Only YouTube/i,
    "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ": /Only YouTube/i,
    "javascript:alert(1)": /does not look like|Only YouTube/i,
    "ftp://youtube.com/watch?v=dQw4w9WgXcQ": /does not look like/i,
  };
  for (const [url, msg] of Object.entries(bad)) {
    const r = Y.parseYouTubeUrl(url);
    assert.equal(r.ok, false, url);
    assert.match(r.error, msg, url);
  }
});
test("player errors: embedding disabled (101/150) → clear message", () => {
  assert.match(Y.playerErrorMessage(150), /does not allow/);
  assert.match(Y.playerErrorMessage(101), /does not allow/);
  assert.match(Y.playerErrorMessage(100), /not found/);
});

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------
test("timestamps: parse", () => {
  assert.equal(T.parseTimestamp("00:00:01.500"), 1.5);
  assert.equal(T.parseTimestamp("01:02:03,250"), 3723.25);
  assert.equal(T.parseTimestamp("2:03"), 123);
  assert.equal(T.parseTimestamp("12:05.5"), 725.5);
  assert.equal(T.parseTimestamp("1:75"), null);
  assert.equal(T.parseTimestamp("abc"), null);
});
test("timestamps: format", () => {
  assert.equal(T.formatTime(65), "1:05");
  assert.equal(T.formatTime(3723.9), "1:02:03");
  assert.equal(T.formatTime(0), "0:00");
});

// ---------------------------------------------------------------------------
// VTT / SRT / TXT
// ---------------------------------------------------------------------------
const VTT = `WEBVTT
Kind: captions
Language: en

NOTE this is a comment

00:00:01.000 --> 00:00:03.500
<v Anna>Hello and welcome to the show.

00:00:03.500 --> 00:00:06.000
<v Anna>Today we talk about <i>coffee</i> &amp; tea.

00:00:09.000 --> 00:00:11.000
<v Ben>Thanks, Anna!
`;
test("VTT: cues, times, speakers, tags and entities removed, NOTE skipped", () => {
  const r = T.parseTranscript(VTT, "show.vtt");
  assert.equal(r.format, "vtt");
  assert.equal(r.cues.length, 3);
  assert.equal(r.timed, true);
  assert.deepEqual(r.cues[0], { s: 1, e: 3.5, t: "Hello and welcome to the show.", sp: "Anna" });
  assert.equal(r.cues[1].t, "Today we talk about coffee & tea.");
  assert.equal(r.cues[2].sp, "Ben");
});
test("VTT: YouTube rolling auto-captions are not repeated", () => {
  const auto = `WEBVTT

00:00:00.000 --> 00:00:02.000
so today we are

00:00:02.000 --> 00:00:04.000
so today we are going to learn

00:00:04.000 --> 00:00:04.010
so today we are going to learn
`;
  const r = T.parseTranscript(auto, "a.vtt");
  assert.deepEqual(r.cues.map((c) => c.t), ["so today we are", "going to learn"]);
});
const SRT = `1
00:00:01,000 --> 00:00:04,000
Good morning, everyone.

2
00:00:04,500 --> 00:00:08,000
MARIA: Let's start with
the first question.

3
00:00:20,000 --> 00:00:22,000
{\\an8}Any questions?
`;
test("SRT: cues, multi-line text joined, speaker label, position tag removed", () => {
  const r = T.parseTranscript(SRT, "talk.srt");
  assert.equal(r.format, "srt");
  assert.equal(r.cues.length, 3);
  assert.equal(r.cues[1].sp, "MARIA");
  assert.equal(r.cues[1].t, "Let's start with the first question.");
  assert.equal(r.cues[2].t, "Any questions?");
  assert.equal(r.cues[2].s, 20);
});
test("SRT is detected without a file name", () => {
  assert.equal(T.parseTranscript(SRT).format, "srt");
});
test("TXT: YouTube 'Show transcript' copy (time line, then text)", () => {
  const txt = "0:00\nhi everyone welcome back\n0:04\ntoday I want to show you\n1:15\nhow to make coffee at home";
  const r = T.parseTranscript(txt, "t.txt");
  assert.equal(r.format, "txt");
  assert.equal(r.timed, true);
  assert.deepEqual(r.cues.map((c) => c.s), [0, 4, 75]);
  assert.equal(r.cues[0].e, 4);
});
test("TXT: '[0:12] text' and '0:12 text' lines", () => {
  const r = T.parseTranscript("[0:12] First line here.\n0:20 Second line here.\n(1:02:03) Third line.", "x.txt");
  assert.deepEqual(r.cues.map((c) => c.s), [12, 20, 3723]);
});
test("TXT: plain text keeps paragraphs and speakers (no times)", () => {
  const r = T.parseTranscript("Anna: Hello there, how are you?\nBen: Fine, thanks.\n\nThis is a new paragraph\nthat wraps onto two lines.", "p.txt");
  assert.equal(r.timed, false);
  assert.equal(r.cues.length, 3);
  assert.equal(r.cues[0].sp, "Anna");
  assert.equal(r.cues[2].pb, true);
  assert.equal(r.cues[2].t, "This is a new paragraph that wraps onto two lines.");
  const paras = T.toParagraphs(r.cues);
  assert.equal(paras.length, 3);
});
test("errors: empty, too short, malformed VTT/SRT, too long", () => {
  assert.throws(() => T.parseTranscript("   \n  "), /empty/);
  assert.throws(() => T.parseTranscript("hi"), /very short/);
  assert.throws(() => T.parseTranscript("WEBVTT\n\nthis is not a cue\nno times here", "x.vtt"), /could not find any captions/i);
  assert.throws(() => T.parseTranscript("1\nnot a time\nhello", "x.srt"), /could not find any captions/i);
  assert.throws(() => T.parseTranscript("word ".repeat(60_000)), /too long/);
  assert.throws(() => T.parseTranscript("x".repeat(T.MAX_RAW_CHARS + 1)), /too long/);
  assert.throws(() => T.parseTranscript(null), /could not be read/);
});
test("binary garbage does not crash", () => {
  assert.throws(() => T.parseTranscript("\u0000\u0000\u0000", "x.srt"), /empty|captions/);
});

// ---------------------------------------------------------------------------
// Paragraphs, active line, export, AI text
// ---------------------------------------------------------------------------
test("paragraphs: never one big block (long timed text is split)", () => {
  const cues = Array.from({ length: 80 }, (_, i) => ({ s: i * 3, e: i * 3 + 3, t: `This is sentence number ${i} in a long talk.` }));
  const paras = T.toParagraphs(cues);
  assert.ok(paras.length >= 6, `${paras.length} paragraphs`);
  for (const p of paras) assert.ok(p.cues.map((i) => cues[i].t).join(" ").split(" ").length <= 125);
});
test("paragraphs: new one on speaker change and after a pause", () => {
  const r = T.parseTranscript(VTT, "a.vtt");
  const paras = T.toParagraphs(r.cues);
  assert.equal(paras.length, 2);
  assert.equal(paras[0].speaker, "Anna");
  assert.equal(paras[1].speaker, "Ben");
  assert.equal(paras[1].start, 9);
});
test("active line while the video plays", () => {
  const cues = [{ s: 0, e: 4, t: "a" }, { s: 4, e: 75, t: "b" }, { s: 75, e: null, t: "c" }];
  assert.equal(T.activeCue(cues, 0), 0);
  assert.equal(T.activeCue(cues, 65), 1);
  assert.equal(T.activeCue(cues, 75.1), 2);
  assert.equal(T.activeCue([{ s: null, e: null, t: "x" }], 10), -1);
});
test("copy / download text: paragraphs, optional times and speakers", () => {
  const r = T.parseTranscript(VTT, "a.vtt");
  const plain = T.transcriptToText(r.cues, false);
  const timed = T.transcriptToText(r.cues, true);
  assert.equal(plain, "Anna: Hello and welcome to the show. Today we talk about coffee & tea.\n\nBen: Thanks, Anna!");
  assert.match(timed, /^\[0:01\] Anna: Hello/);
  assert.match(timed, /\n\n\[0:09\] Ben: Thanks/);
});
test("AI text = only the original transcript words, cut at the limit", () => {
  const r = T.parseTranscript(VTT, "a.vtt");
  const ai = T.transcriptForAi(r.cues);
  assert.equal(ai.cut, false);
  assert.ok(!/-->|WEBVTT|NOTE|<v/.test(ai.text));
  const long = Array.from({ length: 5000 }, (_, i) => ({ s: i, e: i + 1, t: `Line ${i} with a few words.` }));
  const cut = T.transcriptForAi(long, 1000);
  assert.equal(cut.cut, true);
  assert.ok(cut.text.length <= 1000);
});

console.log(`\n${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
