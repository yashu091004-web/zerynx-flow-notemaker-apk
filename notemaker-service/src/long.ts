// Long meetings (about 25 minutes and more).
//
// One listen call cannot write a whole 1–2 hour transcript: the answer (plus thinking) would pass
// Gemini's 65,536 output-token limit. So the recording is uploaded ONCE, cached, and the listen
// step runs per time window ("write only 20:00–40:00"). Every window call still hears the whole
// recording, so it can compare voices with earlier parts. To keep the labels the same across windows,
// each call gets the voices found so far, with a few of their lines and times
// ("Speaker 2 = Hardik, says at 12:31 'I'll fix the login bug'"). The windows are then merged, and
// the notes are written from the full transcript as text (cheap).
//
// Everything here is plain logic (no API calls), so it is unit-tested.

import type { MeetingResult } from "./gemini.js";
import { SURE } from "./speakers.js";

type Line = MeetingResult["transcript"][number];
type Speaker = MeetingResult["speakers"][number];

// Audio costs a fixed 32 tokens per second in Gemini, so countTokens (free) gives the length.
export const AUDIO_TOKENS_PER_SECOND = 32;

const envNum = (name: string, def: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};
// Window length. 20 min ≈ 3–4k words, far below the output limit even with HIGH thinking.
export const chunkSeconds = () => envNum("GEMINI_CHUNK_MINUTES", 20) * 60;
// Only split when it pays off: a 22-minute meeting still goes in one listen call.
export const isLong = (seconds: number) => seconds > chunkSeconds() * 1.25;
// Gemini can take about 9.5 hours of audio in one request
export const MAX_SECONDS = 9 * 3600;

// "mm:ss", "m:ss", "h:mm:ss", "75:30" -> seconds. NaN if unreadable.
export function parseTime(t: string): number {
  const parts = String(t ?? "").trim().replace(/^\[|\]$/g, "").split(":").map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

// seconds -> "mm:ss" (minutes keep counting past 60: "75:30"), same style as short meetings
export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

// [start, end) windows covering the recording; a short tail is merged into the last window
export function planWindows(totalSeconds: number, chunk = chunkSeconds()): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (let start = 0; start < totalSeconds; start += chunk) out.push({ start, end: Math.min(start + chunk, totalSeconds) });
  if (out.length > 1 && out[out.length - 1].end - out[out.length - 1].start < chunk / 4) {
    const tail = out.pop()!;
    out[out.length - 1].end = tail.end;
  }
  return out;
}

// The voices found so far, for the next window's prompt: label, name (if sure) and up to
// `samples` lines spread over the meeting, longest first (more voice to compare).
export function speakerAnchors(transcript: Line[], speakers: Speaker[], samples = 3): string[] {
  const out: string[] = [];
  for (const s of speakers) {
    const lines = transcript.filter((l) => l.speaker === s.label && l.text.trim().split(/\s+/).length >= 4);
    const picked = [...lines].sort((a, b) => b.text.length - a.text.length).slice(0, samples).sort((a, b) => parseTime(a.t) - parseTime(b.t));
    if (!picked.length) {
      const any = transcript.find((l) => l.speaker === s.label);
      if (any) picked.push(any);
    }
    const who = s.name && SURE.has(s.basis) ? ` (this is ${s.name})` : "";
    const quotes = picked.map((l) => `at ${l.t} says "${clip(l.text, 90)}"`).join("; ");
    out.push(`${s.label}${who}: ${quotes || "spoke earlier"}`);
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// Extra prompt lines for one window of the listen step
export function windowPrompt(w: { start: number; end: number }, total: number, anchors: string[]): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(
    `This recording is long (${formatTime(total)}), so the transcript is written in parts. ` +
      `In this answer write ONLY the part from ${formatTime(w.start)} up to ${formatTime(w.end)}: every turn that starts in that range` +
      (w.end < total ? ` (finish a turn that starts before ${formatTime(w.end)} even if it runs past it)` : "") +
      `. Nothing before ${formatTime(w.start)}, nothing after.`
  );
  lines.push(`"t" is always the time from the start of the whole recording, as mm:ss (past one hour the minutes keep counting: 75:30).`);
  if (anchors.length) {
    lines.push(
      "Voices already labelled in the earlier parts. Listen to them at the given times and use the SAME label for the same voice; " +
        "a voice that is not on this list gets the next free number:"
    );
    for (const a of anchors) lines.push(`- ${a}`);
    lines.push(`"speakers": list every voice that speaks in this part (and only those), with the name if this part makes it clear.`);
  }
  return lines.join("\n");
}

// Keep a window's turns that belong to it (models sometimes start a little early or run late):
// [start, end) with the end left open for the last window. Unreadable times stay (in order).
export function clipWindow(lines: Line[], w: { start: number; end: number }, isLast: boolean): Line[] {
  return lines.filter((l) => {
    const s = parseTime(l.t);
    if (!Number.isFinite(s)) return true;
    return s >= w.start - 1 && (isLast || s < w.end);
  });
}

// Merge a window into what we have. Drops a first line that repeats the previous window's last line
// (same speaker and text at the boundary).
export function appendWindow(all: Line[], part: Line[]): Line[] {
  const last = all[all.length - 1];
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const rest = part.filter((l, i) => !(i === 0 && last && l.speaker === last.speaker && norm(l.text) === norm(last.text)));
  return [...all, ...rest];
}

// Speakers from several windows: one entry per label. A sure name (introduced / answered) beats a
// guess; a guess beats unknown; the first sure name found wins (it is evidence from earlier).
export function mergeSpeakers(lists: Speaker[][]): Speaker[] {
  const rank = (s: Speaker) => (s.name && SURE.has(s.basis) ? 2 : s.name && s.basis === "guess" ? 1 : 0);
  const byLabel = new Map<string, Speaker>();
  for (const list of lists) {
    for (const s of list) {
      const have = byLabel.get(s.label);
      if (!have || rank(s) > rank(have)) byLabel.set(s.label, { ...s });
    }
  }
  const num = (l: string) => Number(/(\d+)\s*$/.exec(l)?.[1] ?? 1e9);
  return [...byLabel.values()].sort((a, b) => num(a.label) - num(b.label));
}
