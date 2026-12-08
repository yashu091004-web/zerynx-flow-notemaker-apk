// In-person meetings: Gemini labels voices "Speaker 1", "Speaker 2"… and only suggests a name
// when the recording makes it clear. We keep the labelled result as-is and swap labels for names
// when the notes are read, so a wrong name can be corrected later and every place updates
// (transcript, next steps, action-item owners, decisions…).

import type { MeetingResult } from "./gemini.js";

export type SpeakerNames = Record<string, string>; // "Speaker 2" -> "Hardik"

// How a voice's name is known. Only "introduced" / "answered" are applied automatically;
// a "guess" is shown to the user as a suggestion and used only after they confirm it.
export const SPEAKER_BASIS = ["introduced", "answered", "guess", "unknown"] as const;
export type SpeakerBasis = (typeof SPEAKER_BASIS)[number];
export const SURE: ReadonlySet<SpeakerBasis> = new Set<SpeakerBasis>(["introduced", "answered"]);

const LABEL_ANY = /\bspeaker[\s_-]*(\d{1,3})\b/gi;
const canonical = (n: string | number) => `Speaker ${Number(n)}`;

/** "speaker 2", "Speaker2", "SPEAKER_02" -> "Speaker 2" */
export function canonicalizeLabels(s: string): string {
  return s.replace(LABEL_ANY, (_m, n) => canonical(n));
}

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const asString = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

function mapStrings<T>(value: T, f: (s: string) => string): T {
  if (typeof value === "string") return f(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, f);
    return out as T;
  }
  return value;
}

/** Make Gemini's JSON safe to use: every field present, labels in one spelling. */
export function normalizeResult(input: unknown): MeetingResult {
  const r = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const base: MeetingResult = {
    title: asString(r.title) || "Meeting notes",
    purpose: asString(r.purpose),
    takeaways: asArray<any>(r.takeaways).map((t) => ({ title: asString(t?.title), text: asString(t?.text) })),
    topics: asArray<any>(r.topics).map((t) => ({ title: asString(t?.title), points: asArray<unknown>(t?.points).map(asString) })),
    next_steps: asArray<any>(r.next_steps).map((n) => ({ who: asString(n?.who), items: asArray<unknown>(n?.items).map(asString) })),
    action_items: asArray<any>(r.action_items).map((a) => ({
      text: asString(a?.text), who: asString(a?.who), due: asString(a?.due), t: asString(a?.t), project: asString(a?.project), description: asString(a?.description),
    })),
    weekly_deliverables: asArray<any>(r.weekly_deliverables).map((w) => ({ text: asString(w?.text), who: asString(w?.who), project: asString(w?.project) })),
    decisions: asArray<any>(r.decisions).map((d) => ({ text: asString(d?.text), t: asString(d?.t) })),
    questions_yours: asArray<unknown>(r.questions_yours).map(asString),
    questions_theirs: asArray<unknown>(r.questions_theirs).map(asString),
    transcript: asArray<any>(r.transcript).map((t) => ({ t: asString(t?.t), speaker: asString(t?.speaker), text: asString(t?.text) })),
    speakers: asArray<any>(r.speakers).map((s) => {
      let name = asString(s?.name).trim();
      if (/^speaker[\s_-]*\d+$/i.test(name)) name = ""; // a label is not a name
      const said = asString(s?.basis) as SpeakerBasis;
      // Unknown/missing basis: treat a name as a guess, never as certain
      const basis: SpeakerBasis = !name ? "unknown" : SPEAKER_BASIS.includes(said) && said !== "unknown" ? said : "guess";
      return { label: asString(s?.label), name, basis, evidence: asString(s?.evidence) };
    }),
  };
  const result = mapStrings(base, canonicalizeLabels);

  // Every voice that speaks gets a speakers entry, even if Gemini forgot to list it.
  const seen = new Map(result.speakers.filter((s) => /^Speaker \d+$/.test(s.label)).map((s) => [s.label, s]));
  for (const line of result.transcript) {
    if (/^Speaker \d+$/.test(line.speaker) && !seen.has(line.speaker)) {
      seen.set(line.speaker, { label: line.speaker, name: "", basis: "unknown", evidence: "" });
    }
  }
  result.speakers = [...seen.values()].sort((a, b) => labelNo(a.label) - labelNo(b.label));
  return result;
}

const labelNo = (label: string) => Number(label.replace(/\D/g, "")) || 0;

/** Snap a suggested name to the attendee list ("hardik" / "Hardik Shah" -> "Hardik"). */
export function matchAttendee(name: string, attendees: string[]): string {
  const n = name.trim();
  if (!n) return "";
  const lower = n.toLowerCase();
  const exact = attendees.find((a) => a.toLowerCase() === lower);
  if (exact) return exact;
  const first = lower.split(/\s+/)[0];
  const byFirst = attendees.filter((a) => a.toLowerCase().split(/\s+/)[0] === first);
  return byFirst.length === 1 ? byFirst[0] : n;
}

/** Names Gemini was sure about (introduced / answered), matched to the attendee list. */
export function initialNames(result: MeetingResult, attendees: string[]): SpeakerNames {
  const names: SpeakerNames = {};
  for (const s of result.speakers) {
    if (!SURE.has(s.basis)) continue;
    const name = matchAttendee(s.name, attendees);
    if (name && !/^Speaker \d+$/i.test(name)) names[s.label] = name;
  }
  return names;
}

/** Labels -> names in every text of the result. Unnamed voices stay "Speaker N". */
export function applyNames(result: MeetingResult, names: SpeakerNames): MeetingResult {
  const swap = (s: string) => s.replace(/\bSpeaker \d+\b/g, (label) => names[label] || label);
  const { speakers, ...rest } = result;
  return { ...mapStrings(rest, swap), speakers };
}

/** Validate a user's correction: only known labels, trimmed, empty = "unknown again". */
export function mergeNames(current: SpeakerNames, update: unknown, knownLabels: string[]): SpeakerNames {
  if (!update || typeof update !== "object" || Array.isArray(update)) throw new Error("names must be an object like {\"Speaker 1\": \"Kartik\"}");
  const next = { ...current };
  for (const [rawLabel, rawName] of Object.entries(update as Record<string, unknown>)) {
    const label = canonicalizeLabels(rawLabel.trim());
    if (!knownLabels.includes(label)) throw new Error(`Unknown speaker "${rawLabel}"`);
    if (typeof rawName !== "string") throw new Error(`Name for ${label} must be text`);
    const name = rawName.trim().slice(0, 80);
    if (/^Speaker \d+$/i.test(name)) throw new Error(`"${name}" is not a person's name`);
    if (name) next[label] = name;
    else delete next[label];
  }
  return next;
}
