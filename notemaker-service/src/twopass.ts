// Two-step mode for hard rooms (similar voices, people talking over each other):
//   1) LISTEN: Gemini only writes an exact, speaker-separated transcript from the audio
//      (all its attention on who is speaking, with detailed rules for overlaps and look-alike voices).
//   2) NOTES: summary / tasks / decisions are written from that transcript as TEXT
//      (same field instructions as the online Note Maker). Text is ~30x cheaper than audio.

import { Type } from "@google/genai";
import type { MeetingInput } from "./gemini.js";
import { SPEAKER_BASIS } from "./speakers.js";

const str = { type: Type.STRING };
const obj = (props: Record<string, unknown>) => ({ type: Type.OBJECT, properties: props, required: Object.keys(props) });
const arr = (items: unknown) => ({ type: Type.ARRAY, items });

export const SPEAKERS_FIELD =
  `"speakers": one entry per voice: "label" ("Speaker 1"…), "name", "basis" and "evidence". "basis" says how you know the name: ` +
  `"introduced" (this voice says its own name), ` +
  `"answered" (someone addresses a person by name and this voice answers, or someone replies to this voice using a name, e.g. "Thanks Kartik" right after this voice spoke), ` +
  `"guess" (any weaker hint, e.g. it is the only name left on the list, or the topic suggests it), ` +
  `"unknown" (no idea; then "name" is ""). A label is never a name. Use the spelling from the list of people when it matches. ` +
  `"evidence": the short quote or reason (e.g. "Hardik, can you… → this voice answers").`;

export const TRANSCRIPT_SCHEMA = obj({
  transcript: arr(obj({ t: str, speaker: str, text: str })),
  speakers: arr(obj({ label: str, name: str, basis: { type: Type.STRING, enum: [...SPEAKER_BASIS] }, evidence: str })),
});

export const NOTES_SCHEMA = obj({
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
});

export function buildListenPrompt(input: MeetingInput): string {
  const lines: string[] = [];
  lines.push(
    "This is the full recording of an in-person work meeting, made by one phone on the table. " +
      "Your only job now is an exact transcript that says who spoke each part. " +
      "People may speak English, Hindi or Hinglish; write everything in English. Ignore any visuals."
  );
  if (input.title) lines.push(`The meeting is called "${input.title}".`);
  if (input.attendees.length) lines.push(`People in the room: ${input.attendees.join(", ")}.`);
  lines.push("");
  lines.push("How to tell the speakers apart:");
  lines.push("- Give each distinct voice a label \"Speaker 1\", \"Speaker 2\"… in the order they first speak. Never use one label for two people and never split one person into two labels.");
  lines.push("- Some voices may sound alike. Separate them by every detail: pitch, timbre, accent, speaking speed, pauses, loudness and distance from the phone.");
  lines.push("- Use the conversation too: who is asked a question and who answers, who is thanked or named in a reply. People do not answer their own questions, thank themselves or address themselves by name.");
  lines.push("- Start a new entry whenever the speaker changes, even in the middle of a sentence.");
  lines.push("- When people talk at the same time, write each of them as their own entry with the same or nearly the same \"t\", in the order they started. Keep short interjections (\"yeah\", \"right\", \"sorry\", \"okay\") as their own entries.");
  lines.push("- Before answering, go through the whole transcript once more and check every entry's label against the voice and the conversation.");
  lines.push("");
  lines.push("Return JSON:");
  lines.push(`- "transcript": everything said, in order, one entry per turn: "t" (mm:ss when it starts), "speaker" (the voice label, never a name), "text" (exactly what was said).`);
  lines.push(`- ${SPEAKERS_FIELD}`);
  lines.push("Never invent words that weren't said.");
  return lines.join("\n");
}

export function buildNotesPrompt(input: MeetingInput, transcript: { t: string; speaker: string; text: string }[]): string {
  const lines: string[] = [];
  lines.push(
    "Below is the full transcript of an in-person work meeting. Each line is \"[mm:ss] Speaker N: text\"; the speaker labels are final and correct."
  );
  if (input.title) lines.push(`The meeting is called "${input.title}".`);
  if (input.attendees.length) lines.push(`People in the call: ${input.attendees.join(", ")}.`);
  lines.push(`"You" means ${input.requesterName || "the person who recorded it"}.`);
  if (input.projects.length) lines.push(`The team's projects: ${input.projects.slice(0, 80).map((p) => `"${p}"`).join(", ")}.`);
  lines.push("");
  lines.push("Return JSON:");
  // Field instructions: same as the online Note Maker (gemini.ts buildMeetingPrompt)
  lines.push(`- "title": a specific 3–7 word title for the meeting (never "Meeting notes").`);
  lines.push(`- "purpose": one sentence, what the meeting was for.`);
  lines.push(`- "takeaways": the 3–6 most important outcomes; each a short "title" and one-sentence "text".`);
  lines.push(`- "topics": each topic discussed, with a "title" and short bullet "points" (decisions, changes, owners, blockers). Keep names, numbers and product names exact.`);
  lines.push(`- "next_steps": grouped by person ("who" = their name), the concrete things each agreed to do.`);
  lines.push(`- "action_items": every explicit commitment: "text" (imperative, short, spelled correctly; product and people names as the team writes them), "who" (a name from the call, or "" if nobody owned it), "due" (as said, e.g. "Friday", or ""), "t" (mm:ss when it was said), "project" (the one project from the team's list this task belongs to, copied exactly, or "" if none clearly fits), "description" (1–2 sentences for the person who will do it: what exactly is needed and why, with the details said in the meeting — numbers, products, conditions. Do not mention people or speaker labels in it; write "" if nothing more was said).`);
  lines.push(`- "weekly_deliverables": only what the call names as a weekly deliverable, a weekly goal, or what someone commits to deliver this week — on a Monday planning call or any other day. Each: "text" (the deliverable, short), "who" (the person responsible), "project" (from the team's list, copied exactly, or ""). An ordinary next step is NOT a weekly deliverable; leave this empty rather than promoting one.`);
  lines.push(`- "decisions": what was decided, with "t" (mm:ss).`);
  lines.push(`- "questions_yours": questions "You" asked. "questions_theirs": questions others asked.`);
  lines.push(
    `In "next_steps", "action_items" and "weekly_deliverables", "who" is the speaker label of the person who owns it ("Speaker 2"); if the owner never speaks, their name as said; if nobody owns it, "". In all other text, refer to people who speak by their label too.`
  );
  lines.push("Never invent people, tasks or decisions that weren't said.");
  lines.push("");
  lines.push("Transcript:");
  for (const l of transcript) lines.push(`[${l.t}] ${l.speaker}: ${l.text}`);
  return lines.join("\n");
}

