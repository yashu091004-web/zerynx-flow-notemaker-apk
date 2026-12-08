// Same approach as the online Notetaker (Zernyx Flow: src/lib/server/meeting-notes.ts):
// upload the WHOLE recording to the Gemini Files API, then ONE generateContent call
// that returns transcript + summary + action items together, forced into a JSON schema.
//
// If the online prompt/schema changes in the main repo, copy the change here too.

import { GoogleGenAI, PartMediaResolutionLevel, Type, createUserContent, type Part, type ThinkingLevel } from "@google/genai";
import { normalizeResult, SPEAKER_BASIS, type SpeakerBasis } from "./speakers.js";
import { isTransient } from "./errors.js";
import { extractAacFromMp4 } from "./mp4audio.js";
import { rm } from "node:fs/promises";
import { buildListenPrompt, buildNotesPrompt, NOTES_SCHEMA, SPEAKERS_FIELD, TRANSCRIPT_SCHEMA } from "./twopass.js";
import {
  AUDIO_TOKENS_PER_SECOND, MAX_SECONDS, appendWindow, chunkSeconds, clipWindow, formatTime, isLong, mergeSpeakers,
  planWindows, speakerAnchors, windowPrompt,
} from "./long.js";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("GEMINI_API_KEY is missing. Put it in .env (local) or Railway Variables.");

const ai = new GoogleGenAI({ apiKey });
const MODEL = process.env.GEMINI_MEETING_MODEL || "gemini-3.5-flash";

export type MeetingInput = {
  title?: string;
  attendees: string[]; // names picked in the app
  requesterName: string; // the logged-in user ("You")
  projects: string[]; // team project names (optional, max 80)
};

export type MeetingResult = {
  title: string;
  purpose: string;
  takeaways: { title: string; text: string }[];
  topics: { title: string; points: string[] }[];
  next_steps: { who: string; items: string[] }[];
  action_items: { text: string; who: string; due: string; t: string; project: string; description: string }[];
  weekly_deliverables: { text: string; who: string; project: string }[];
  decisions: { text: string; t: string }[];
  questions_yours: string[];
  questions_theirs: string[];
  transcript: { t: string; speaker: string; text: string }[];
  // In-room only: one entry per voice ("Speaker 1"…) and who it is, if the recording makes it clear
  speakers: { label: string; name: string; evidence: string; basis: SpeakerBasis }[];
};

// ---------- Prompt (copied from buildMeetingPrompt; Meet captions removed, in-room speaker rules added) ----------
// Online, Meet captions say who spoke. In a room there is only one mixed recording, so Gemini
// labels each voice "Speaker N" and names it only on clear evidence. The server swaps labels for
// names afterwards (and again whenever the user corrects a name), so a wrong guess is never baked in.
export function buildMeetingPrompt(input: MeetingInput): string {
  const lines: string[] = [];
  lines.push(
    "This is the full recording (audio or video) of a work meeting. Use only what is said in it; ignore the visuals. " +
      "People may speak English, Hindi or Hinglish; write everything in English."
  );
  if (input.title) lines.push(`The meeting is called "${input.title}".`);
  if (input.attendees.length) lines.push(`People in the call: ${input.attendees.join(", ")}.`);
  lines.push(
    "It was recorded in person by one phone on the table, so there are no captions: tell the people apart by their voices. " +
      'Give each distinct voice a label "Speaker 1", "Speaker 2"… in the order they first speak, and keep the same label for the same voice for the whole meeting. ' +
      "Do not give two people one label, and do not split one person into two labels."
  );
  lines.push(`"You" means ${input.requesterName || "the person who recorded it"}.`);
  if (input.projects.length) {
    lines.push(`The team's projects: ${input.projects.slice(0, 80).map((p) => `"${p}"`).join(", ")}.`);
  }
  lines.push("");
  lines.push("Return JSON:");
  lines.push(`- "title": a specific 3–7 word title for the meeting (never "Meeting notes").`);
  lines.push(`- "purpose": one sentence, what the meeting was for.`);
  lines.push(`- "takeaways": the 3–6 most important outcomes; each a short "title" and one-sentence "text".`);
  lines.push(
    `- "topics": each topic discussed, with a "title" and short bullet "points" (decisions, changes, owners, blockers). Keep names, numbers and product names exact.`
  );
  lines.push(`- "next_steps": grouped by person ("who" = their name), the concrete things each agreed to do.`);
  lines.push(
    `- "action_items": every explicit commitment: "text" (imperative, short, spelled correctly; product and people names as the team writes them), "who" (a name from the call, or "" if nobody owned it), "due" (as said, e.g. "Friday", or ""), "t" (mm:ss when it was said), "project" (the one project from the team's list this task belongs to, copied exactly, or "" if none clearly fits), "description" (1–2 sentences for the person who will do it: what exactly is needed and why, with the details said in the meeting — numbers, products, conditions. Do not mention people or speaker labels in it; write "" if nothing more was said).`
  );
  lines.push(
    `- "weekly_deliverables": only what the call names as a weekly deliverable, a weekly goal, or what someone commits to deliver this week — on a Monday planning call or any other day. Each: "text" (the deliverable, short), "who" (the person responsible), "project" (from the team's list, copied exactly, or ""). An ordinary next step is NOT a weekly deliverable; leave this empty rather than promoting one.`
  );
  lines.push(`- "decisions": what was decided, with "t" (mm:ss).`);
  lines.push(`- "questions_yours": questions "You" asked. "questions_theirs": questions others asked.`);
  lines.push(
    `- "transcript": the whole call in order, one entry per turn: "t" (mm:ss), "speaker" (the person's name when you can tell, else "Speaker 1", "Speaker 2"…), "text".`
  );
  lines.push(`- ${SPEAKERS_FIELD}`);
  lines.push(
    `In "transcript", "speaker" is always the voice label ("Speaker 2"), never a name. In "next_steps", "action_items" and "weekly_deliverables", "who" is the label of the voice that owns it; if the owner never speaks, their name as said; if nobody owns it, "". In the other summary text (purpose, takeaways, topics, decisions, questions), refer to people who speak by their label too. This does not apply to "speakers": there "name" is the real name or "".`
  );
  lines.push("Never invent people, tasks or decisions that weren't said.");
  return lines.join("\n");
}

// ---------- Schema (same shape as SCHEMA in meeting-notes.ts) ----------
const str = { type: Type.STRING };
const obj = (props: Record<string, unknown>) => ({
  type: Type.OBJECT,
  properties: props,
  required: Object.keys(props),
});
const arr = (items: unknown) => ({ type: Type.ARRAY, items });

export const SCHEMA = obj({
  title: str,
  purpose: str,
  takeaways: arr(obj({ title: str, text: str })),
  topics: arr(obj({ title: str, points: arr(str) })),
  next_steps: arr(obj({ who: str, items: arr(str) })),
  action_items: arr(obj({ text: str, who: str, due: str, t: str, project: str, description: str })),
  weekly_deliverables: arr(obj({ text: str, who: str, project: str })),
  decisions: arr(obj({ text: str, t: str })),
  questions_yours: arr(str),
  questions_theirs: arr(str),
  transcript: arr(obj({ t: str, speaker: str, text: str })),
  speakers: arr(obj({ label: str, name: str, basis: { type: Type.STRING, enum: [...SPEAKER_BASIS] }, evidence: str })),
});

// Gemini "high demand" spells can last a minute or two: 5 tries over ~75 s, then the job queue
// retries the whole job later (see jobs.ts), keeping the recording.
export async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 5, baseMs = 5000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= tries || !isTransient(e)) throw e;
      const wait = Math.min(baseMs * 2 ** (attempt - 1), 30_000);
      console.warn(`[gemini] ${label} failed (attempt ${attempt}/${tries}): ${(e as Error).message}; retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// ---------- Token usage ----------

// Video: only the speech matters. Sending the file labelled as audio makes Gemini read just the
// sound track: measured on a 64 s meeting video, 8,600 -> 4,300 tokens with the same names/owners
// (frames also distracted it from the voices). If Gemini rejects that, the real video is sent at
// low resolution (all frames kept: lowering fps dropped the last seconds of speech).
const AUDIO_TRACK_OF: Record<string, string> = {
  "video/mp4": "audio/mp4",
  "video/webm": "audio/webm",
  "video/3gpp": "audio/3gpp",
};
function mediaPart(uri: string, mimeType: string): Part {
  const part: Part = { fileData: { fileUri: uri, mimeType } };
  if (mimeType.startsWith("video/")) part.mediaResolution = { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW };
  return part;
}

export type Usage = { input: number; output: number; thinking: number; cached: number; total: number };
export let lastUsage: Usage | null = null;

// GEMINI_PIPELINE = single (one call) | two-pass (listen, then notes from text)
// two-pass is the default: on a hard test meeting (similar voices, overlaps) it kept voices apart 97–100%
// vs 92% for one call, and got task owners right 95–100% vs 81%, for ~2x the tokens.
const pipeline = () => ((process.env.GEMINI_PIPELINE || "two-pass").toLowerCase() === "single" ? "single" : "two-pass");
const thinkingLevel = () => (process.env.GEMINI_THINKING_LEVEL || "LOW").toUpperCase();
// The listening step decides who spoke: it gets more thinking by default
// MEDIUM: on the overlap test video as accurate as HIGH (and on the similar-voices test), in half the time
const listenThinking = () => (process.env.GEMINI_LISTEN_THINKING || "MEDIUM").toUpperCase();

function logUsage() {
  const u = lastUsage!;
  console.log(`[gemini] tokens: input=${u.input} (cached ${u.cached}) output=${u.output} thinking=${u.thinking} total=${u.total}`);
}

// The answer did not fit in Gemini's output limit: the caller splits the work into smaller parts.
export class OutputTooLong extends Error {}

async function generate(label: string, parts: (Part | string)[], schema: unknown, level: string, cachedContent?: string): Promise<unknown> {
  const started = Date.now();
  const response = await withRetry(label, () =>
    ai.models.generateContent({
      model: MODEL,
      contents: createUserContent(parts),
      config: {
        ...(cachedContent ? { cachedContent } : {}),
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: schema,
        maxOutputTokens: 65536,
        ...(level === "DEFAULT" ? {} : { thinkingConfig: { thinkingLevel: level as ThinkingLevel } }),
        httpOptions: { timeout: 15 * 60_000 }, // a 20-minute window with HIGH thinking can take several minutes
      },
    })
  );
  const u = response.usageMetadata;
  console.log(`[gemini] ${label}: ${((Date.now() - started) / 1000).toFixed(1)}s (thinking ${u?.thoughtsTokenCount ?? 0}, output ${u?.candidatesTokenCount ?? 0} tokens)`);
  lastUsage!.input += u?.promptTokenCount ?? 0;
  lastUsage!.output += u?.candidatesTokenCount ?? 0;
  lastUsage!.thinking += u?.thoughtsTokenCount ?? 0;
  lastUsage!.cached += u?.cachedContentTokenCount ?? 0;
  lastUsage!.total += u?.totalTokenCount ?? 0;
  if (response.candidates?.[0]?.finishReason === "MAX_TOKENS") {
    throw new OutputTooLong(`${label}: Gemini's answer was cut off (output limit)`);
  }
  const text = response.text;
  if (!text) throw new Error("Gemini returned an empty response");
  return JSON.parse(text);
}

// ---------- The call ----------
export async function analyzeMeeting(
  filePath: string,
  mimeType: string,
  input: MeetingInput
): Promise<MeetingResult> {
  // MP4 / MOV / 3GP video: upload only its sound (much smaller, faster to upload and to process)
  if (["video/mp4", "video/quicktime", "video/3gpp"].includes(mimeType)) {
    const aac = `${filePath}.audio.aac`;
    try {
      const bytes = await extractAacFromMp4(filePath, aac);
      if (bytes) {
        console.log(`[gemini] sending only the sound of the video (${(bytes / 1e6).toFixed(1)} MB)`);
        try {
          return await analyzeAs(aac, "audio/aac", input);
        } catch (e) {
          const rejected = (e as { status?: number }).status === 400 || /could not process/i.test((e as Error).message);
          if (isTransient(e) || !rejected) throw e;
          console.warn(`[gemini] the extracted sound was rejected (${(e as Error).message.slice(0, 120)}); sending the file`);
        }
      }
    } finally {
      await rm(aac, { force: true }).catch(() => {});
    }
  }
  const audioOnly = AUDIO_TRACK_OF[mimeType];
  if (!audioOnly) return analyzeAs(filePath, mimeType, input);
  try {
    return await analyzeAs(filePath, audioOnly, input);
  } catch (e) {
    // Only when Gemini rejected the file itself (not busy, not "too long": those would just cost twice)
    const rejected = (e as { status?: number }).status === 400 || /could not process/i.test((e as Error).message);
    if (isTransient(e) || !rejected) throw e;
    console.warn(`[gemini] audio-only read of ${mimeType} failed (${(e as Error).message.slice(0, 120)}); sending the video`);
    return analyzeAs(filePath, mimeType, input);
  }
}

// Length of the recording from Gemini's free token count (audio = 32 tokens/s; a real video at low
// resolution ≈ 66 tokens per frame + audio). NaN if it can't be counted (then it is treated as short).
async function measureSeconds(media: Part, mimeType: string): Promise<number> {
  try {
    const r = await withRetry("countTokens", () => ai.models.countTokens({ model: MODEL, contents: createUserContent([media]) }), 3);
    const perSecond = mimeType.startsWith("video/") ? AUDIO_TOKENS_PER_SECOND + 66 : AUDIO_TOKENS_PER_SECOND;
    return (r.totalTokens ?? NaN) / perSecond;
  } catch (e) {
    console.warn(`[gemini] could not measure the recording length: ${(e as Error).message.slice(0, 120)}`);
    return NaN;
  }
}

// Listen to a long recording in time windows. The recording is cached once (each window then pays
// about a quarter of the audio price), and every window gets the voices found so far so the labels
// stay the same. A window whose answer still does not fit is split in half (down to 5 minutes).
async function listenInParts(media: Part, input: MeetingInput, total: number, chunk: number): Promise<MeetingResult> {
  if (!Number.isFinite(total) || !Number.isFinite(chunk)) {
    throw new Error("The meeting is too long for one pass and its length could not be read. Please upload it in parts of about 1 hour.");
  }
  const queue = planWindows(total, chunk);
  let cacheName: string | undefined;
  try {
    const cache = await withRetry("cache", () =>
      ai.caches.create({ model: MODEL, config: { contents: createUserContent([media]), ttl: `${Math.max(1800, queue.length * 900)}s` } })
    );
    cacheName = cache.name;
  } catch (e) {
    // Still works without the cache, it only costs more
    console.warn(`[gemini] could not cache the recording (${(e as Error).message.slice(0, 120)}); sending it with every part`);
  }
  try {
    let transcript: MeetingResult["transcript"] = [];
    const speakerLists: MeetingResult["speakers"][] = [];
    const listenPrompt = buildListenPrompt(input);
    let n = 0;
    while (queue.length) {
      const w = queue.shift()!;
      const isLast = queue.length === 0;
      const prompt = listenPrompt + "\n" + windowPrompt(w, total, speakerAnchors(transcript, mergeSpeakers(speakerLists)));
      let part: MeetingResult;
      try {
        const raw = await generate(`listen ${formatTime(w.start)}-${formatTime(w.end)}`, cacheName ? [prompt] : [media, prompt], TRANSCRIPT_SCHEMA, listenThinking(), cacheName);
        part = normalizeResult(raw);
      } catch (e) {
        if (!(e instanceof OutputTooLong) || w.end - w.start <= 5 * 60) throw e;
        const mid = Math.round((w.start + w.end) / 2);
        console.warn(`[gemini] part ${formatTime(w.start)}-${formatTime(w.end)} too long for one answer; splitting it`);
        queue.unshift({ start: w.start, end: mid }, { start: mid, end: w.end });
        continue;
      }
      n++;
      const kept = clipWindow(part.transcript, w, isLast);
      console.log(`[gemini] part ${n} ${formatTime(w.start)}-${formatTime(w.end)}: ${kept.length} turns, voices ${part.speakers.map((s) => s.label).join(", ")}`);
      transcript = appendWindow(transcript, kept);
      speakerLists.push(part.speakers);
    }
    return normalizeResult({ transcript, speakers: mergeSpeakers(speakerLists) });
  } finally {
    if (cacheName) ai.caches.delete({ name: cacheName }).catch(() => {});
  }
}

async function analyzeAs(filePath: string, mimeType: string, input: MeetingInput): Promise<MeetingResult> {
  // 1) Upload the audio/video to the Gemini Files API
  const t0 = Date.now();
  let file = await withRetry("upload", () => ai.files.upload({ file: filePath, config: { mimeType } }));

  try {
    // 2) Wait until Gemini has processed the file (video takes longer than audio)
    const started = Date.now();
    while (file.state === "PROCESSING") {
      if (Date.now() - started > 20 * 60_000) throw new Error("Gemini file processing took too long");
      await new Promise((r) => setTimeout(r, 1500));
      file = await withRetry("files.get", () => ai.files.get({ name: file.name! }));
    }
    if (file.state === "FAILED") throw new Error("Gemini could not process the audio/video file");
    console.log(`[gemini] upload + file processing: ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    const media = mediaPart(file.uri!, file.mimeType || mimeType);
    lastUsage = { input: 0, output: 0, thinking: 0, cached: 0, total: 0 };
    const seconds = await measureSeconds(media, file.mimeType || mimeType);
    if (seconds > MAX_SECONDS) throw new Error("The recording is longer than 9 hours. Please upload it in parts.");
    const long = isLong(seconds);
    if (long) console.log(`[gemini] long recording (${formatTime(seconds)}): listening in parts of ${chunkSeconds() / 60} min`);

    // Long meetings always use two steps: one call cannot write a 1-hour transcript and the notes together
    if (pipeline() === "two-pass" || long) {
      // 3a) LISTEN: speaker-separated transcript only, maximum attention on voices
      let heard: MeetingResult;
      if (long) {
        heard = await listenInParts(media, input, seconds, chunkSeconds());
      } else {
        try {
          heard = normalizeResult(await generate("listen", [media, buildListenPrompt(input)], TRANSCRIPT_SCHEMA, listenThinking()));
        } catch (e) {
          // A very dense meeting just under the long limit: split it after all
          if (!(e instanceof OutputTooLong) || !Number.isFinite(seconds)) throw e;
          console.warn("[gemini] transcript did not fit in one answer; listening in two parts");
          heard = await listenInParts(media, input, seconds, Math.ceil(seconds / 2));
        }
      }
      // 3b) NOTES from the transcript text (cheap: no audio)
      const notes = await generate("notes", [buildNotesPrompt(input, heard.transcript)], NOTES_SCHEMA, thinkingLevel()).catch((e) => {
        throw e instanceof OutputTooLong ? new Error("The notes for this meeting were too long to write. Please upload it in parts.") : e;
      });
      logUsage();
      return normalizeResult({ ...(notes as object), transcript: heard.transcript, speakers: heard.speakers });
    }

    // 3) ONE call: transcript + summary + action items (same settings as online)
    const result = await generate("notes", [media, buildMeetingPrompt(input)], SCHEMA, thinkingLevel()).catch(async (e) => {
      if (!(e instanceof OutputTooLong)) throw e;
      // Too much for one answer: do it in two steps (and parts if needed) instead
      console.warn("[gemini] single call did not fit; switching to two steps");
      const heard = await listenInParts(media, input, seconds, Number.isFinite(seconds) ? Math.min(chunkSeconds(), Math.ceil(seconds / 2)) : NaN);
      const notes = await generate("notes", [buildNotesPrompt(input, heard.transcript)], NOTES_SCHEMA, thinkingLevel());
      return { ...(notes as object), transcript: heard.transcript, speakers: heard.speakers };
    });
    logUsage();
    return normalizeResult(result);
  } finally {
    // 4) Don't leave meeting audio sitting in Gemini storage
    ai.files.delete({ name: file.name! }).catch(() => {});
  }
}
