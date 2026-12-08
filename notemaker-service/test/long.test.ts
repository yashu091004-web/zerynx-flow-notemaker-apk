// Long meetings: splitting into windows and merging them back (no API calls)
import { test } from "node:test";
import assert from "node:assert/strict";

import { appendWindow, clipWindow, formatTime, isLong, mergeSpeakers, parseTime, planWindows, speakerAnchors, windowPrompt } from "../src/long.js";

test("long: times in and out (minutes keep counting past an hour)", () => {
  assert.equal(parseTime("00:00"), 0);
  assert.equal(parseTime("5:07"), 307);
  assert.equal(parseTime("75:30"), 4530);
  assert.equal(parseTime("1:15:30"), 4530);
  assert.equal(parseTime("[12:01]"), 721);
  assert.ok(Number.isNaN(parseTime("")));
  assert.ok(Number.isNaN(parseTime("soon")));
  assert.equal(formatTime(4530), "75:30");
  assert.equal(formatTime(65.4), "01:05");
});

test("long: only recordings well past one window are split", () => {
  assert.equal(isLong(22 * 60), false); // 22 min: one listen call
  assert.equal(isLong(26 * 60), true);
  assert.equal(isLong(NaN), false); // unknown length: treated as short
});

test("long: windows cover the whole recording, a short tail joins the last window", () => {
  assert.deepEqual(planWindows(3600, 1200), [
    { start: 0, end: 1200 }, { start: 1200, end: 2400 }, { start: 2400, end: 3600 },
  ]);
  // 62 min: the last 2 minutes don't get their own call
  assert.deepEqual(planWindows(3720, 1200), [
    { start: 0, end: 1200 }, { start: 1200, end: 2400 }, { start: 2400, end: 3720 },
  ]);
  const w = planWindows(2 * 3600 + 17, 1200);
  assert.equal(w[0].start, 0);
  assert.equal(w[w.length - 1].end, 7217);
  for (let i = 1; i < w.length; i++) assert.equal(w[i].start, w[i - 1].end);
});

test("long: a window keeps only its own turns; the last one keeps the end", () => {
  const lines = [
    { t: "19:50", speaker: "Speaker 1", text: "early" },
    { t: "20:00", speaker: "Speaker 1", text: "start" },
    { t: "39:59", speaker: "Speaker 2", text: "inside" },
    { t: "40:00", speaker: "Speaker 2", text: "next window" },
    { t: "??", speaker: "Speaker 2", text: "unknown time stays" },
  ];
  const mid = clipWindow(lines, { start: 1200, end: 2400 }, false).map((l) => l.text);
  assert.deepEqual(mid, ["start", "inside", "unknown time stays"]);
  const last = clipWindow(lines, { start: 1200, end: 2400 }, true).map((l) => l.text);
  assert.deepEqual(last, ["start", "inside", "next window", "unknown time stays"]);
});

test("long: a turn repeated at the boundary is kept once", () => {
  const a = [{ t: "19:58", speaker: "Speaker 1", text: "So we ship on Friday." }];
  const b = [
    { t: "19:58", speaker: "Speaker 1", text: "so we ship on friday" },
    { t: "20:03", speaker: "Speaker 2", text: "Okay." },
  ];
  assert.deepEqual(appendWindow(a, b).map((l) => l.text), ["So we ship on Friday.", "Okay."]);
});

test("long: speakers from several parts: a sure name wins and is not overwritten by a later guess", () => {
  const merged = mergeSpeakers([
    [
      { label: "Speaker 1", name: "", basis: "unknown", evidence: "" },
      { label: "Speaker 2", name: "Hardik", basis: "answered", evidence: "Hardik, can you…" },
    ],
    [
      { label: "Speaker 2", name: "Kartik", basis: "guess", evidence: "topic" },
      { label: "Speaker 1", name: "Priya", basis: "introduced", evidence: "I'm Priya" },
      { label: "Speaker 10", name: "", basis: "unknown", evidence: "" },
      { label: "Speaker 3", name: "Asha", basis: "guess", evidence: "" },
    ],
  ]);
  assert.deepEqual(merged.map((s) => `${s.label}=${s.name}/${s.basis}`), [
    "Speaker 1=Priya/introduced", "Speaker 2=Hardik/answered", "Speaker 3=Asha/guess", "Speaker 10=/unknown",
  ]);
});

test("long: the next window is told the voices so far, with real lines to compare", () => {
  const transcript = [
    { t: "00:05", speaker: "Speaker 1", text: "Hi everyone, I'm Priya and I run the release." },
    { t: "00:09", speaker: "Speaker 2", text: "Yeah." },
    { t: "03:40", speaker: "Speaker 1", text: "Let's go through the open bugs one by one please." },
  ];
  const speakers = [
    { label: "Speaker 1", name: "Priya", basis: "introduced" as const, evidence: "" },
    { label: "Speaker 2", name: "Kartik", basis: "guess" as const, evidence: "" },
  ];
  const anchors = speakerAnchors(transcript, speakers);
  assert.match(anchors[0], /^Speaker 1 \(this is Priya\): at 00:05 says "Hi everyone.*"; at 03:40 says/);
  // a guess is not passed on as a fact; a voice with only short lines still gets one line
  assert.equal(anchors[1], 'Speaker 2: at 00:09 says "Yeah."');

  const p = windowPrompt({ start: 1200, end: 2400 }, 3725, anchors);
  assert.match(p, /ONLY the part from 20:00 up to 40:00/);
  assert.match(p, /recording is long \(62:05\)/);
  assert.match(p, /SAME label/);
  assert.match(p, /- Speaker 1 \(this is Priya\)/);
  // last window: no "finish a turn past the end" note
  assert.doesNotMatch(windowPrompt({ start: 2400, end: 3725 }, 3725, anchors), /runs past it/);
});

test("video: the sound is taken out of an MP4 as valid AAC frames", async (t) => {
  const { extractAacFromMp4 } = await import("../src/mp4audio.js");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const video = path.join(import.meta.dirname, "../../test-media/meeting-5-people-overlap.mp4");
  if (!(await fs.stat(video).catch(() => null))) return t.skip("test video not present");
  const out = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "aac-")), "a.aac");
  const bytes = await extractAacFromMp4(video, out);
  assert.ok(bytes && bytes > 100_000 && bytes < (await fs.stat(video)).size / 3, `bytes=${bytes}`);
  // Every frame starts with the ADTS sync word and its length leads exactly to the next one
  const b = await fs.readFile(out);
  let p = 0, frames = 0;
  while (p < b.length) {
    assert.equal(b[p], 0xff); assert.equal(b[p + 1] & 0xf6, 0xf0);
    p += ((b[p + 3] & 3) << 11) | (b[p + 4] << 3) | (b[p + 5] >> 5);
    frames++;
  }
  assert.equal(p, b.length);
  const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000][(b[2] >> 2) & 0xf];
  const seconds = (frames * 1024) / rate;
  assert.ok(Math.abs(seconds - 185) < 3, `seconds=${seconds}`); // the video is 3:05
  // Not an MP4 -> null (caller uploads the original)
  assert.equal(await extractAacFromMp4(path.join(import.meta.dirname, "long.test.ts"), out + "2"), null);
});
