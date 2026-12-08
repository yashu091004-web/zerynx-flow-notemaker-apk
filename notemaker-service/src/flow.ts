// Zernyx Flow: an in-person meeting becomes a note in Zernyx Flow, exactly like the online
// Notetaker's (zernyx flow: src/lib/server/notetaker-process.ts writeMeetingNote +
// src/lib/server/meeting-notes.ts toMeetingAnalysis + src/lib/meeting-report.ts parseMeetingReport).
//
// The person who recorded it then opens the note in Zernyx Flow, checks each action item (owner,
// due date, description, project) and presses "Create task": that is the approval. Nothing is
// assigned before that. Unlike the online flow, the items are NOT sent to the workspace admins:
// the recorder approves.
//
// Everything is written AS the logged-in user (their token, row-level security applies), so the
// note can only go into a workspace they belong to, with themselves as the owner. No Zernyx Flow
// code or database change is needed.
//
// Speakers: the transcript, decisions and action items keep "Speaker 2" and speaker_names maps it to
// the person; Zernyx Flow swaps the names in when it shows them (and its own rename updates them).
// The meeting summary block (meeting_report) is shown as stored, so it is written with the names,
// and a name corrected later in the app is replaced in it too.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MeetingResult } from "./gemini.js";
import type { JobRecord } from "./store.js";
import { applyNames, type SpeakerNames } from "./speakers.js";
import { toDueDate } from "./dates.js";
import { parseTime } from "./long.js";

export type FlowUser = { id: string; name: string; email: string; organizationId: string | null };
export type FlowPerson = { uid: string; name: string; email?: string | null };
export type FlowProject = { id: string; name: string };

// ---------- Reading from Zernyx Flow (as the user) ----------

/** The Zernyx Flow user behind a login (users.auth_user_id = the Supabase auth id). */
export async function flowUser(db: SupabaseClient, authUid: string): Promise<FlowUser | null> {
  const { data, error } = await db.from("users").select("id, name, email, organization_id").eq("auth_user_id", authUid).maybeSingle();
  if (error) throw new Error(`Could not read your Zernyx Flow account: ${error.message}`);
  if (!data) return null;
  return { id: String(data.id), name: String(data.name ?? ""), email: String(data.email ?? ""), organizationId: data.organization_id ? String(data.organization_id) : null };
}

/** Active members of a workspace (names to pick as attendees, and to match speakers to). */
export async function flowMembers(db: SupabaseClient, org: string): Promise<FlowPerson[]> {
  const { data: rows, error } = await db.from("organization_members").select("user_id").eq("organization_id", org).eq("status", "ACTIVE");
  if (error) throw new Error(`Could not read the workspace members: ${error.message}`);
  const ids = [...new Set((rows ?? []).map((r) => String(r.user_id)))];
  if (!ids.length) return [];
  const people: FlowPerson[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e2 } = await db.from("users").select("id, name, email").in("id", ids.slice(i, i + 200));
    if (e2) throw new Error(`Could not read the workspace members: ${e2.message}`);
    for (const u of data ?? []) people.push({ uid: String(u.id), name: String(u.name ?? ""), email: u.email ? String(u.email) : null });
  }
  return people.filter((p) => p.name || p.email).sort((a, b) => (a.name || a.email || "").localeCompare(b.name || b.email || ""));
}

/** The projects the user is in, in this workspace (same query as the online Notetaker). */
export async function flowProjects(db: SupabaseClient, uid: string, org: string): Promise<FlowProject[]> {
  const { data: memberRows } = await db.from("project_members").select("project_id").eq("user_id", uid);
  const ids = (memberRows ?? []).map((m) => String(m.project_id));
  if (!ids.length) return [];
  const { data } = await db.from("projects").select("id, name, deleted_at").eq("organization_id", org).in("id", ids);
  return (data ?? []).filter((p) => !p.deleted_at && p.name).map((p) => ({ id: String(p.id), name: String(p.name) }));
}

// ---------- Name matching (copied from zernyx flow src/lib/note-action-people.ts) ----------

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const HONORIFICS = /\s+(sir|ma'?am|madam|ji|bhai|sahab|saab)$/i;
function clean(raw: string): string {
  let out = norm(raw);
  for (;;) {
    const next = out.replace(HONORIFICS, "");
    if (next === out) return next;
    out = next;
  }
}

/** The uid this name means, or null when nothing matches it exactly enough (never a guess). */
export function matchPersonByName(people: readonly FlowPerson[], raw: string | null | undefined): string | null {
  const want = clean(raw ?? "");
  if (!want || /^speaker\s*\d+$/.test(want) || want === "you" || want === "unassigned") return null;
  const exact = people.filter((p) => norm(p.name) === want || norm(p.email ?? "") === want);
  if (exact.length === 1) return exact[0]!.uid;
  if (exact.length > 1) return null;
  const byFirst = people.filter((p) => norm(p.name).split(" ")[0] === want);
  if (byFirst.length > 1) return null;
  if (byFirst.length === 1) return byFirst[0]!.uid;
  const byLocal = people.filter((p) => norm((p.email ?? "").split("@")[0] ?? "") === want);
  if (byLocal.length === 1) return byLocal[0]!.uid;
  const byPrefix = people.filter((p) => norm(p.name).length > 2 && want.startsWith(`${norm(p.name)} `));
  if (byPrefix.length === 1) return byPrefix[0]!.uid;
  return null;
}

// ---------- Building the note (pure, unit-tested) ----------

const seconds = (t: string) => {
  const s = parseTime(t);
  return Number.isFinite(s) ? Math.max(0, Math.floor(s)) : 0;
};

/** "Speaker 2" -> { name, uid } for every voice that has a name (uid only when it is one teammate). */
export function flowSpeakerNames(names: SpeakerNames, people: readonly FlowPerson[]): Record<string, { name: string; uid: string | null }> {
  const out: Record<string, { name: string; uid: string | null }> = {};
  for (const [label, name] of Object.entries(names)) {
    if (name.trim()) out[label] = { name: name.trim(), uid: matchPersonByName(people, name) };
  }
  return out;
}

/** The due date Zernyx Flow would store for a phrase: that day at 09:00 in the recorder's time zone. */
export function flowDueDate(said: string, recordedAt: Date, tzOffsetMin: number | undefined): string | undefined {
  if (tzOffsetMin === undefined || !Number.isFinite(tzOffsetMin)) return undefined; // let Zernyx Flow read the phrase itself
  // the calendar day of the meeting where it happened
  const local = new Date(recordedAt.getTime() - tzOffsetMin * 60_000);
  const meetingDay = new Date(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 12);
  const day = toDueDate(said, meetingDay);
  if (!day) return undefined;
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 9, 0) + tzOffsetMin * 60_000).toISOString();
}

export type NoteRow = Record<string, unknown> & { id: string };

export type FlowReport = ReturnType<typeof buildReport>;

/** The summary block (meeting_report), like toMeetingAnalysis + parseMeetingReport, written with the names. */
export function buildReport(raw: MeetingResult, names: SpeakerNames, attendees: string[]) {
  const r = applyNames(raw, names);
  return {
    purpose: r.purpose.trim(),
    takeaways: r.takeaways.map((t) => ({ title: t.title.trim(), text: t.text.trim() })).filter((t) => t.title || t.text),
    topics: r.topics.map((t) => ({ title: t.title.trim(), points: t.points.map((p) => p.trim()).filter(Boolean) })).filter((t) => t.title || t.points.length),
    nextSteps: r.next_steps.map((s) => ({ who: s.who.trim(), items: s.items.map((i) => i.trim()).filter(Boolean) })).filter((s) => s.items.length),
    actionItems: r.action_items.map((a) => ({ text: a.text.trim(), who: a.who.trim(), due: a.due.trim(), t: seconds(a.t) })).filter((a) => a.text),
    attendees,
    questions: { yours: r.questions_yours.map((q) => q.trim()).filter(Boolean), theirs: r.questions_theirs.map((q) => q.trim()).filter(Boolean) },
    weeklyDeliverables: r.weekly_deliverables.map((d) => ({ text: d.text.trim(), who: d.who.trim() })).filter((d) => d.text),
  };
}

const isEmptyReport = (report: FlowReport) =>
  !report.purpose && !report.takeaways.length && !report.topics.length && !report.actionItems.length && !report.weeklyDeliverables.length;

/**
 * New names in the summary block without touching edits made in Zernyx Flow: every text that is
 * still exactly what we wrote last time (built from the labelled result + the old names) is replaced
 * by the same text built with the new names; anything else (edited in Zernyx Flow) is kept.
 * Building from the labelled result means two people with similar names can never be mixed up.
 */
export function refreshReport(stored: unknown, before: unknown, after: unknown): unknown {
  if (typeof stored === "string") return typeof before === "string" && stored === before && typeof after === "string" ? after : stored;
  if (Array.isArray(stored)) return stored.map((v, i) => refreshReport(v, Array.isArray(before) ? before[i] : undefined, Array.isArray(after) ? after[i] : undefined));
  if (stored && typeof stored === "object") {
    const b = (before && typeof before === "object" ? before : {}) as Record<string, unknown>;
    const a = (after && typeof after === "object" ? after : {}) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, refreshReport(v, b[k], a[k])]));
  }
  return stored;
}

/**
 * The tini_notes row for a finished meeting, field for field like the online Notetaker's insert.
 * `raw` is the labelled result ("Speaker 2"); names travel in speaker_names.
 */
export function buildFlowNote(
  job: JobRecord,
  user: FlowUser & { organizationId: string },
  people: readonly FlowPerson[],
  projects: readonly FlowProject[],
): NoteRow {
  const raw = job.raw as MeetingResult;
  const names = job.speakerNames ?? {};
  const matchProject = (said: string) => projects.find((p) => p.name.trim().toLowerCase() === said.trim().toLowerCase()) ?? null;
  const recordedAt = new Date(job.input.recordedAt);

  const report = buildReport(raw, names, job.input.attendees);
  const emptyReport = isEmptyReport(report);

  const turns = raw.transcript
    .map((l) => ({ speaker: l.speaker.trim() || "Speaker", text: l.text.trim(), t: seconds(l.t) }))
    .filter((l) => l.text);
  const decisions = raw.decisions.map((d) => ({ text: d.text.trim(), t: seconds(d.t) })).filter((d) => d.text);

  // Zernyx Flow puts names into an item's text and owner, but not into its description
  const named = applyNames(raw, names).action_items;
  const withProject = (said: string) => {
    const p = matchProject(said);
    return { project: p?.name ?? "", projectId: p?.id ?? null };
  };
  const items = raw.action_items.map((a, i) => ({ a, description: named[i]?.description ?? "" })).filter(({ a }) => a.text.trim());
  const actionItems = [
    ...items.map(({ a, description: d }, i) => {
      const dueDate = flowDueDate(a.due, recordedAt, job.input.tzOffset);
      const description = d.trim();
      return {
        id: `mt-${i + 1}`,
        text: a.text.trim(),
        who: a.who.trim(),
        due: a.due.trim(),
        ...withProject(a.project),
        kind: "TASK" as const,
        ...(description ? { description } : {}),
        ...(dueDate ? { dueDate } : {}),
      };
    }),
    ...raw.weekly_deliverables.filter((d) => d.text.trim()).map((d, i) => ({
      id: `wd-${i + 1}`,
      text: d.text.trim(),
      who: d.who.trim(),
      due: "",
      ...withProject(d.project),
      kind: "DELIVERABLE" as const,
    })),
  ];

  const now = new Date().toISOString();
  return {
    id: job.id, // the job id: saving twice can never make a second note
    organization_id: user.organizationId,
    created_by: user.id,
    title: (job.input.title?.trim() || raw.title.trim() || "Meeting notes").slice(0, 200),
    mode: "IN_PERSON",
    status: "STOPPED",
    transcript: turns.map((t) => `${t.speaker}: ${t.text}`).join("\n"),
    summary: report.purpose,
    turns,
    key_points: [],
    decisions,
    questions: [...report.questions.yours, ...report.questions.theirs],
    marks: [],
    action_items: actionItems,
    action_item_task_ids: [],
    linked_task_ids: [],
    speaker_names: flowSpeakerNames(names, people),
    shared_with: [],
    duration_sec: turns.length ? Math.max(...turns.map((t) => t.t)) : 0,
    project_id: null,
    project_name: "",
    access_scope: "PRIVATE",
    meeting_report: emptyReport ? null : report,
    starred: false,
    created_at: now,
    updated_at: now,
  };
}

// ---------- Writing ----------

export type FlowSaved = { noteId: string; organizationId: string; savedAt: string };

/**
 * Save the meeting as a Zernyx Flow note (once). Returns the note id. Saving again only refreshes
 * the speaker names; it never overwrites edits made in Zernyx Flow or creates a second note.
 */
export async function saveToFlow(db: SupabaseClient, authUid: string, job: JobRecord): Promise<FlowSaved> {
  if (job.status !== "done" || !job.raw) throw new Error("Notes are not ready yet");
  const user = await flowUser(db, authUid);
  if (!user) throw new Error("This login has no Zernyx Flow account. Sign in to Zernyx Flow once with the same email.");
  const org = job.flow && "noteId" in job.flow ? job.flow.organizationId : user.organizationId;
  if (!org) throw new Error("Pick a workspace in Zernyx Flow first, then try again.");
  const people = await flowMembers(db, org).catch(() => [] as FlowPerson[]);

  // Already there (saved before, or a retry after the server died mid-save): only refresh names
  const { data: existing, error: readError } = await db.from("tini_notes").select("id, organization_id").eq("id", job.id).maybeSingle();
  if (readError) throw new Error(`Could not reach Zernyx Flow: ${readError.message}`);
  if (existing) {
    await syncSpeakerNames(db, job, people);
    return { noteId: String(existing.id), organizationId: String(existing.organization_id), savedAt: new Date().toISOString() };
  }

  const projects = await flowProjects(db, user.id, org).catch(() => [] as FlowProject[]);
  const row = buildFlowNote(job, { ...user, organizationId: org }, people, projects);
  const { error } = await db.from("tini_notes").insert(row);
  if (error) {
    if (error.code === "23505") return { noteId: job.id, organizationId: org, savedAt: new Date().toISOString() }; // saved by a parallel call
    throw new Error(`Zernyx Flow did not accept the note: ${error.message}`);
  }

  // "Your meeting notes are ready" in the recorder's Zernyx Flow inbox, like online (best effort)
  const n = row.action_items as unknown[];
  await db.from("notifications").insert({
    id: randomUUID(),
    organization_id: org,
    type: "MEETING_NOTES_READY",
    recipient_uid: user.id,
    actor_name: "Zernyx Flow Notetaker",
    body: `${row.title}: ${n.length} action item${n.length === 1 ? "" : "s"}`,
    project_id: null,
    project_name: null,
    task_title: row.title,
    note_id: job.id,
    is_read: false,
    created_at: new Date().toISOString(),
  }).then(({ error: e }) => { if (e) console.warn(`[flow] notes-ready alert not sent: ${e.message}`); });

  job.flowNamesSent = { ...(job.speakerNames ?? {}) };
  return { noteId: job.id, organizationId: org, savedAt: new Date().toISOString() };
}

/**
 * Names corrected in the app reach the Zernyx Flow note. Names given in Zernyx Flow for voices the
 * app has not named are kept.
 */
export async function syncSpeakerNames(db: SupabaseClient, job: JobRecord, people?: FlowPerson[]): Promise<void> {
  const { data, error } = await db.from("tini_notes").select("organization_id, speaker_names, meeting_report").eq("id", job.id).maybeSingle();
  if (error) throw new Error(`Could not reach Zernyx Flow: ${error.message}`);
  if (!data) return;
  const list = people ?? (await flowMembers(db, String(data.organization_id)).catch(() => [] as FlowPerson[]));
  const current = (data.speaker_names && typeof data.speaker_names === "object" ? data.speaker_names : {}) as Record<string, { name: string; uid: string | null }>;
  const next = { ...current };
  const labels = new Set((job.raw?.speakers ?? []).map((s) => s.label));
  const mine = flowSpeakerNames(job.speakerNames ?? {}, list);
  const sent = job.flowNamesSent ?? {};
  for (const label of labels) {
    if (mine[label]) next[label] = mine[label];
    else if (label in sent) delete next[label]; // the app cleared a name it had sent
  }
  const names = job.speakerNames ?? {};
  const changed = [...labels].some((l) => (sent[l] ?? "") !== (names[l] ?? ""));
  const report = changed && data.meeting_report && job.raw
    ? refreshReport(data.meeting_report, buildReport(job.raw, sent, job.input.attendees), buildReport(job.raw, names, job.input.attendees))
    : undefined;
  const { error: e2 } = await db.from("tini_notes")
    .update({ speaker_names: next, ...(report ? { meeting_report: report } : {}), updated_at: new Date().toISOString() })
    .eq("id", job.id);
  if (e2) throw new Error(`Zernyx Flow did not accept the names: ${e2.message}`);
  job.flowNamesSent = { ...names };
}
