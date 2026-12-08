// The outbox: every meeting is saved on the phone first, then uploaded and followed until the
// notes are ready. Survives no network, app restarts and server restarts:
//   saved → uploading → processing → done   (or error, with a reason)
// The same clientId is sent on every upload attempt, so the server never creates two jobs.
//
// Plain TypeScript with injected dependencies (no React Native imports) so it can be unit-tested.

export type OutboxState = "saved" | "uploading" | "processing" | "done" | "error";

export type OutboxEntry = {
  clientId: string;
  uri: string; // local file (deleted once the notes are done)
  name: string;
  mimeType: string;
  sizeBytes?: number;
  title: string;
  attendees: string[];
  recordedAt: string;
  createdAt: string;
  state: OutboxState;
  jobId?: string;
  error?: string;
  attempts: number;
};

export type OutboxDeps = {
  load(): Promise<string | null>;
  persist(json: string): Promise<void>;
  upload(e: OutboxEntry): Promise<string>; // -> jobId
  wait(jobId: string, onTick: (s: number) => void): Promise<{ status: string; error?: string }>;
  deleteFile(uri: string): Promise<void>;
  isRetryable(err: unknown): boolean;
  sleep(ms: number): Promise<void>;
};

const UPLOAD_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];
const KEEP_DONE = 30;

export class Outbox {
  private entries: OutboxEntry[] = [];
  private loaded = false;
  private inFlight = new Map<string, Promise<OutboxEntry>>();
  private listeners = new Set<(e: OutboxEntry[]) => void>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private deps: OutboxDeps) {}

  async init() {
    if (this.loaded) return;
    try {
      const raw = await this.deps.load();
      const parsed = raw ? JSON.parse(raw) : [];
      this.entries = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.entries = [];
    }
    // Anything that was mid-upload when the app died goes back to "saved"
    for (const e of this.entries) if (e.state === "uploading") e.state = e.jobId ? "processing" : "saved";
    // Keep the 30 most recent finished meetings in the list (their notes stay on the server)
    const done = this.list().filter((e) => e.state === "done");
    const drop = new Set(done.slice(KEEP_DONE));
    this.entries = this.entries.filter((e) => !drop.has(e));
    this.loaded = true;
    await this.save();
  }

  list(): OutboxEntry[] {
    return [...this.entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(clientId: string) {
    return this.entries.find((e) => e.clientId === clientId);
  }

  subscribe(fn: (e: OutboxEntry[]) => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  async add(entry: Omit<OutboxEntry, "state" | "attempts" | "createdAt">): Promise<OutboxEntry> {
    await this.init();
    const e: OutboxEntry = { ...entry, state: "saved", attempts: 0, createdAt: new Date().toISOString() };
    this.entries.push(e);
    await this.save();
    return e;
  }

  /**
   * Try a failed meeting again. If the server already made a job for it (and that job failed),
   * a new clientId is used so the server makes a fresh job instead of returning the failed one.
   */
  async retry(clientId: string): Promise<OutboxEntry> {
    await this.init();
    const e = this.get(clientId);
    if (!e) throw new Error("Meeting not found on this phone");
    if (this.inFlight.has(clientId)) return this.inFlight.get(clientId)!;
    if (e.state === "error") {
      await this.update(e, e.jobId ? { state: "saved", jobId: undefined, error: undefined, clientId: newClientId() } : { state: "saved", error: undefined });
    }
    return this.process(e.clientId);
  }

  async remove(clientId: string) {
    const e = this.get(clientId);
    if (!e) return;
    if (this.inFlight.has(clientId)) throw new Error("This meeting is being uploaded right now");
    this.entries = this.entries.filter((x) => x !== e);
    await this.deps.deleteFile(e.uri).catch(() => {});
    await this.save();
  }

  /**
   * Upload (if needed) and wait for the notes. Calling it twice for the same meeting
   * returns the same promise instead of uploading twice.
   */
  process(clientId: string, onTick: (s: number) => void = () => {}): Promise<OutboxEntry> {
    const running = this.inFlight.get(clientId);
    if (running) return running;
    const p = this.run(clientId, onTick).finally(() => this.inFlight.delete(clientId));
    this.inFlight.set(clientId, p);
    return p;
  }

  /** Continue every unfinished meeting (on app start, when the app comes back to the front, "Retry"). */
  async resumeAll() {
    await this.init();
    const todo = this.entries.filter((e) => e.state === "saved" || e.state === "processing");
    await Promise.allSettled(todo.map((e) => this.process(e.clientId)));
  }

  private async run(clientId: string, onTick: (s: number) => void, reuploaded = false): Promise<OutboxEntry> {
    await this.init();
    const e = this.get(clientId);
    if (!e) throw new Error("Meeting not found on this phone");
    if (e.state === "done") return e;

    // 1) Upload, retrying on network problems
    if (!e.jobId) {
      for (let i = 0; ; i++) {
        await this.update(e, { state: "uploading", error: undefined, attempts: e.attempts + 1 });
        try {
          const jobId = await this.deps.upload(e);
          await this.update(e, { jobId, state: "processing" });
          break;
        } catch (err) {
          const retryable = this.deps.isRetryable(err);
          if (!retryable) {
            await this.update(e, { state: "error", error: errMsg(err) });
            return e;
          }
          if (i >= UPLOAD_BACKOFF_MS.length) {
            // Still offline: keep it safe on the phone; resumeAll() tries again later
            await this.update(e, { state: "saved", error: `Waiting for connection (${errMsg(err)})` });
            return e;
          }
          await this.deps.sleep(UPLOAD_BACKOFF_MS[i]);
        }
      }
    }

    // 2) Wait for the notes
    try {
      const job = await this.deps.wait(e.jobId!, onTick);
      if (job.status === "done") {
        await this.update(e, { state: "done", error: undefined });
        await this.deps.deleteFile(e.uri).catch(() => {}); // notes are on the server now
      } else {
        await this.update(e, { state: "error", error: job.error || "Processing failed" });
      }
    } catch (err) {
      if (this.deps.isRetryable(err)) {
        await this.update(e, { state: "processing", error: `Waiting for connection (${errMsg(err)})` });
      } else if ((err as { status?: number })?.status === 404 && !reuploaded) {
        // Server lost the job (e.g. redeploy without a disk): upload the recording again
        await this.update(e, { state: "saved", jobId: undefined, error: undefined });
        return this.run(clientId, onTick, true);
      } else {
        await this.update(e, { state: "error", error: errMsg(err) });
      }
    }
    return e;
  }

  private async update(e: OutboxEntry, patch: Partial<OutboxEntry>) {
    Object.assign(e, patch);
    for (const k of Object.keys(patch) as (keyof OutboxEntry)[]) if (patch[k] === undefined) delete e[k];
    await this.save();
  }

  /** Writes are serialised so a slow write never overwrites a newer one. */
  private save(): Promise<void> {
    const json = JSON.stringify(this.entries);
    this.chain = this.chain.catch(() => {}).then(() => this.deps.persist(json));
    const snapshot = this.list();
    this.listeners.forEach((fn) => fn(snapshot));
    return this.chain;
  }
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** RFC 4122 v4 id without native modules. */
export function newClientId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
