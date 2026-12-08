// Jobs are saved to disk (one JSON file each), so a restart or crash doesn't lose meetings:
// unfinished jobs are picked up again on start. Behind a small interface so it can move to
// Supabase (or another DB) without touching the routes.
//
// On Railway, mount a volume and point DATA_DIR at it; otherwise the disk is wiped on redeploy.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { MeetingResult } from "./gemini.js";
import type { SpeakerNames } from "./speakers.js";

export type JobStatus = "queued" | "processing" | "done" | "error";

export type JobRecord = {
  id: string;
  userId: string;
  clientId?: string; // set by the app, so a retried upload doesn't create a second job
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  input: {
    title?: string;
    attendees: string[];
    projects: string[];
    requesterName: string;
    recordedAt: string;
    tzOffset?: number; // the phone's Date.getTimezoneOffset() in minutes (IST = -330), for due dates
    mimeType: string;
    originalName: string;
    sizeBytes: number;
    filePath: string; // deleted once the job is finished
  };
  raw?: MeetingResult; // Gemini's result, speakers still as "Speaker N"
  speakerNames?: SpeakerNames;
  flow?: { noteId: string; organizationId: string; savedAt: string } | { error: string }; // the Zernyx Flow note
  flowNamesSent?: Record<string, string>; // speaker names last written to that note
  error?: string;
  attempts?: number; // processing attempts so far (busy-Gemini retries)
};

export interface JobStore {
  get(id: string): JobRecord | undefined;
  findByClientId(userId: string, clientId: string): JobRecord | undefined;
  listByUser(userId: string, limit: number): JobRecord[];
  unfinished(): JobRecord[];
  save(job: JobRecord): Promise<void>;
}

export class FileJobStore implements JobStore {
  private jobs = new Map<string, JobRecord>();
  private writes = new Map<string, Promise<void>>();

  constructor(private dir: string) {}

  /** Load every saved job; drop finished ones older than retentionDays. */
  async load(retentionDays: number) {
    await fsp.mkdir(this.dir, { recursive: true });
    const cutoff = Date.now() - retentionDays * 86_400_000;
    for (const name of await fsp.readdir(this.dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.dir, name);
      try {
        const job = JSON.parse(await fsp.readFile(file, "utf8")) as JobRecord;
        const finished = job.status === "done" || job.status === "error";
        if (finished && Date.parse(job.updatedAt) < cutoff) {
          await fsp.unlink(file).catch(() => {});
          continue;
        }
        this.jobs.set(job.id, job);
      } catch (e) {
        console.error(`[store] skipping unreadable ${name}: ${(e as Error).message}`);
      }
    }
    // leftover temp files from a crash mid-write
    for (const name of await fsp.readdir(this.dir)) if (name.endsWith(".tmp")) await fsp.unlink(path.join(this.dir, name)).catch(() => {});
    return this.jobs.size;
  }

  get(id: string) {
    return this.jobs.get(id);
  }

  findByClientId(userId: string, clientId: string) {
    for (const j of this.jobs.values()) if (j.userId === userId && j.clientId === clientId) return j;
    return undefined;
  }

  listByUser(userId: string, limit: number) {
    return [...this.jobs.values()]
      .filter((j) => j.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  unfinished() {
    return [...this.jobs.values()].filter((j) => j.status === "queued" || j.status === "processing");
  }

  /** Writes are atomic (temp file + rename) and serialised per job. */
  save(job: JobRecord): Promise<void> {
    job.updatedAt = new Date().toISOString();
    this.jobs.set(job.id, job);
    const data = JSON.stringify(job);
    const target = path.join(this.dir, `${job.id}.json`);
    const prev = this.writes.get(job.id) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmp, data, "utf8");
        await fsp.rename(tmp, target);
      });
    this.writes.set(job.id, next);
    next.finally(() => { if (this.writes.get(job.id) === next) this.writes.delete(job.id); }).catch(() => {});
    return next;
  }
}

export function ensureDirSync(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}
