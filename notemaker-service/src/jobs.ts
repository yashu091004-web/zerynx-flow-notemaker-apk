// Processing queue + what the app sees.
// Uploads return at once; a small queue runs at most MAX_CONCURRENT_JOBS Gemini calls at a time
// (so 20 people uploading after a meeting doesn't hit Gemini rate limits all at once).

import fsp from "node:fs/promises";

import type { analyzeMeeting, MeetingResult } from "./gemini.js";
import { toDueDate } from "./dates.js";
import { applyNames, initialNames, matchAttendee, type SpeakerNames } from "./speakers.js";
import { friendlyError, isTransient } from "./errors.js";
import type { JobRecord, JobStore } from "./store.js";

export type Analyze = typeof analyzeMeeting;

// When Gemini is busy/down, the whole job is tried again later (recording kept): 1 min, then 5 min.
export const DEFAULT_RETRY_DELAYS_MS = [60_000, 5 * 60_000];

export class JobQueue {
  private waiting: string[] = [];
  private running = 0;
  private scheduled = new Map<string, ReturnType<typeof setTimeout>>();
  private idleWaiters: (() => void)[] = [];

  constructor(
    private store: JobStore,
    private analyze: Analyze,
    private concurrency: number,
    private afterDone?: (job: JobRecord) => Promise<void>,
    private retryDelaysMs: number[] = DEFAULT_RETRY_DELAYS_MS
  ) {}

  enqueue(id: string) {
    const timer = this.scheduled.get(id);
    if (timer) { clearTimeout(timer); this.scheduled.delete(id); }
    if (!this.waiting.includes(id)) this.waiting.push(id);
    this.pump();
  }

  /** Re-queue jobs that were unfinished when the server stopped. */
  async resume() {
    let n = 0;
    for (const job of this.store.unfinished()) {
      const exists = await fsp.stat(job.input.filePath).then(() => true, () => false);
      if (exists) {
        job.status = "queued";
        await this.store.save(job);
        this.enqueue(job.id);
        n++;
      } else {
        job.status = "error";
        job.error = "The server restarted and the recording was lost. Please upload it again.";
        await this.store.save(job);
      }
    }
    return n;
  }

  /** For tests: resolves when nothing is running or waiting. */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private isIdle() {
    return !this.running && !this.waiting.length && !this.scheduled.size;
  }

  private pump() {
    while (this.running < this.concurrency && this.waiting.length) {
      const id = this.waiting.shift()!;
      this.running++;
      this.run(id)
        .catch((e) => console.error(`[jobs] ${id} crashed:`, e))
        .finally(() => {
          this.running--;
          this.pump();
          if (this.isIdle()) this.idleWaiters.splice(0).forEach((r) => r());
        });
    }
  }

  private async run(id: string) {
    const job = this.store.get(id);
    if (!job || job.status === "done" || job.status === "error") return;
    job.status = "processing";
    job.attempts = (job.attempts ?? 0) + 1;
    await this.store.save(job);
    let keepFile = false;

    try {
      const raw = await this.analyze(job.input.filePath, job.input.mimeType, {
        title: job.input.title,
        attendees: job.input.attendees,
        requesterName: job.input.requesterName,
        projects: job.input.projects,
      });
      job.raw = raw;
      job.speakerNames = initialNames(raw, job.input.attendees);
      job.status = "done";
      delete job.error;
      await this.store.save(job);
      if (this.afterDone) {
        await this.afterDone(job).catch((e) => console.error(`[jobs] ${id} afterDone failed:`, e));
      }
    } catch (e) {
      const delay = this.retryDelaysMs[job.attempts - 1];
      if (isTransient(e) && delay !== undefined) {
        // Gemini busy / network: keep the recording and try the whole job again later
        console.warn(`[jobs] ${id} attempt ${job.attempts} failed (${(e as Error).message.slice(0, 120)}); retrying in ${Math.round(delay / 1000)}s`);
        keepFile = true;
        job.status = "queued";
        await this.store.save(job);
        this.scheduled.set(id, setTimeout(() => { this.scheduled.delete(id); this.enqueue(id); }, delay));
        return;
      }
      console.error(`[jobs] ${id} failed:`, (e as Error).message);
      job.status = "error";
      job.error = friendlyError(e);
      await this.store.save(job);
    } finally {
      if (!keepFile) await fsp.unlink(job.input.filePath).catch(() => {});
    }
  }
}

// ---------- What the app gets ----------

// name = used in the notes; suggestion = Gemini's guess, shown to the user but not used until saved
export type PublicSpeaker = { label: string; name: string; suggestion: string; basis: string; evidence: string; confirmed: boolean };

export type ActionItemOut = {
  id: string;
  text: string;
  who: string;
  due: string; // as said
  dueDate: string | null; // YYYY-MM-DD
  project: string;
  description: string;
  kind: "TASK" | "DELIVERABLE";
};

export type PublicJob = {
  id: string;
  clientId?: string;
  status: "processing" | "done" | "error"; // "queued" is shown as processing
  createdAt: string;
  title?: string;
  error?: string;
  result?: {
    title: string;
    summary: string;
    meeting: MeetingResult;
    actionItems: ActionItemOut[];
    speakers: PublicSpeaker[];
    flow?: JobRecord["flow"];
  };
};

export function buildActionItems(meeting: MeetingResult, meetingDate: Date): ActionItemOut[] {
  return [
    ...meeting.action_items.map((a, i) => ({
      id: `mt-${i + 1}`,
      text: a.text,
      who: a.who,
      due: a.due,
      dueDate: toDueDate(a.due, meetingDate),
      project: a.project,
      description: a.description ?? "",
      kind: "TASK" as const,
    })),
    ...meeting.weekly_deliverables.map((w, i) => ({
      id: `wd-${i + 1}`,
      text: w.text,
      who: w.who,
      due: "",
      dueDate: null,
      project: w.project,
      description: "",
      kind: "DELIVERABLE" as const,
    })),
  ];
}

export function toPublic(job: JobRecord): PublicJob {
  const out: PublicJob = {
    id: job.id,
    clientId: job.clientId,
    status: job.status === "queued" ? "processing" : job.status,
    createdAt: job.createdAt,
    title: job.input.title,
  };
  if (job.status === "error") out.error = job.error;
  if (job.status === "done" && job.raw) {
    const names: SpeakerNames = job.speakerNames ?? {};
    const meeting = applyNames(job.raw, names);
    const speakers = job.raw.speakers.map((s) => {
      const name = names[s.label] ?? "";
      return {
        label: s.label,
        name,
        suggestion: !name && s.name ? matchAttendee(s.name, job.input.attendees) : "",
        basis: s.basis,
        evidence: s.evidence,
        confirmed: !!name,
      };
    });
    out.result = {
      title: meeting.title,
      summary: meeting.purpose,
      meeting,
      actionItems: buildActionItems(meeting, new Date(job.input.recordedAt)),
      speakers,
      flow: job.flow,
    };
  }
  return out;
}
