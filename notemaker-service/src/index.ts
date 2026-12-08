import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { requireAuth, displayName, supabaseAsUser, type AuthedRequest } from "./auth.js";
import { analyzeMeeting } from "./gemini.js";
import { flowMembers, flowProjects, flowUser, saveToFlow, syncSpeakerNames } from "./flow.js";
import { isMedia, MAX_UPLOAD_MB, resolveMimeType } from "./media.js";
import { FileJobStore, ensureDirSync, type JobRecord } from "./store.js";
import { JobQueue, toPublic } from "./jobs.js";
import { mergeNames } from "./speakers.js";

// ---------- Storage + queue ----------
const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
ensureDirSync(UPLOAD_DIR);

const store = new FileJobStore(path.join(DATA_DIR, "jobs"));

const queue = new JobQueue(store, analyzeMeeting, Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS) || 2));

// Saving notes into Zernyx Flow is OFF unless ZERNYX_FLOW_NOTES=on, so a test server pointed at the
// production database never writes to it by accident.
const flowNotesOn = () => (process.env.ZERNYX_FLOW_NOTES || "").toLowerCase() === "on";

// One Zernyx Flow save per job at a time (the app may retry while one is running)
const flowSaving = new Map<string, Promise<unknown>>();
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("Zernyx Flow did not answer in time")), ms))]);

// ---------- Upload handling ----------
class UploadRejected extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, _file, cb) => cb(null, randomUUID()),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    file.mimetype = resolveMimeType(file);
    if (isMedia(file.mimetype)) return cb(null, true);
    cb(new UploadRejected(`Only audio or video files can be uploaded (got ${file.mimetype || "unknown type"})`, 400));
  },
});

// Runs multer and turns its errors into clear JSON answers instead of Express's default 500 page
const receiveAudio: express.RequestHandler = (req, res, next) => {
  upload.single("audio")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof UploadRejected) return res.status(err.status).json({ error: err.message });
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: `File too large (max ${MAX_UPLOAD_MB} MB). Extract the audio first.` });
    }
    return res.status(400).json({ error: (err as Error).message || "Upload failed" });
  });
};

const parseList = (v: unknown, max: number): string[] => {
  if (!v) return [];
  let list: unknown[];
  try {
    const x = JSON.parse(String(v));
    list = Array.isArray(x) ? x : [];
  } catch {
    list = String(v).split(",");
  }
  return [...new Set(list.map((s) => String(s).trim().slice(0, 80)).filter(Boolean))].slice(0, max);
};

// ---------- App ----------
const app = express();
app.use(cors());
app.use(express.json({ limit: "64kb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/me", requireAuth, (req: AuthedRequest, res) => {
  res.json({ id: req.user!.id, email: req.user!.email, name: displayName(req.user!) });
});

app.post("/notes", requireAuth, receiveAudio, async (req: AuthedRequest, res) => {
  if (!req.file) return res.status(400).json({ error: "No audio or video file (field name must be 'audio')" });
  const userId = req.user!.id;

  // Same recording uploaded again (app retried after a network drop): return the existing job.
  const clientId = typeof req.body.clientId === "string" ? req.body.clientId.trim().slice(0, 100) : "";
  if (clientId) {
    const existing = store.findByClientId(userId, clientId);
    if (existing) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(200).json({ jobId: existing.id, duplicate: true });
    }
  }

  const recorded = req.body.recordedAt ? new Date(String(req.body.recordedAt)) : new Date();
  const tz = Number(req.body.tzOffset);
  // Like online: Gemini gets the user's Zernyx Flow projects so each task can be put in one (best effort)
  let projects = parseList(req.body.projects, 80);
  if (!projects.length) {
    try {
      const db = supabaseAsUser(req.token!);
      const me = await withTimeout(flowUser(db, userId), 8000);
      if (me?.organizationId) projects = (await withTimeout(flowProjects(db, me.id, me.organizationId), 8000)).map((p) => p.name).slice(0, 80);
    } catch (e) {
      console.warn(`[notes] could not read Zernyx Flow projects: ${(e as Error).message}`);
    }
  }
  const now = new Date().toISOString();
  const job: JobRecord = {
    id: randomUUID(),
    userId,
    clientId: clientId || undefined,
    status: "queued",
    createdAt: now,
    updatedAt: now,
    input: {
      title: String(req.body.title || "").trim().slice(0, 200) || undefined,
      attendees: parseList(req.body.attendees, 50),
      projects,
      requesterName: displayName(req.user!),
      recordedAt: isNaN(recorded.getTime()) ? now : recorded.toISOString(),
      tzOffset: Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : undefined,
      mimeType: req.file.mimetype, // resolved and checked in fileFilter
      originalName: req.file.originalname,
      sizeBytes: req.file.size,
      filePath: req.file.path,
    },
  };

  try {
    await store.save(job);
  } catch (e) {
    await fs.unlink(req.file.path).catch(() => {});
    console.error("[notes] could not save job", e);
    return res.status(500).json({ error: "Could not save the upload, please try again" });
  }
  queue.enqueue(job.id);
  res.status(202).json({ jobId: job.id });
});

app.get("/notes", requireAuth, (req: AuthedRequest, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  res.json({ notes: store.listByUser(req.user!.id, limit).map((j) => {
    const p = toPublic(j);
    return { id: p.id, clientId: p.clientId, status: p.status, createdAt: p.createdAt, title: p.result?.title ?? p.title, error: p.error };
  }) });
});

app.get("/notes/:id", requireAuth, (req: AuthedRequest, res) => {
  const job = store.get(req.params.id);
  if (!job || job.userId !== req.user!.id) return res.status(404).json({ error: "Not found" });
  res.json(toPublic(job));
});

// Correct who a voice is: { "names": { "Speaker 2": "Hardik" } }. Empty name = unknown again.
app.patch("/notes/:id/speakers", requireAuth, async (req: AuthedRequest, res) => {
  const job = store.get(req.params.id);
  if (!job || job.userId !== req.user!.id) return res.status(404).json({ error: "Not found" });
  if (job.status !== "done" || !job.raw) return res.status(409).json({ error: "Notes are not ready yet" });
  try {
    job.speakerNames = mergeNames(job.speakerNames ?? {}, req.body?.names, job.raw.speakers.map((s) => s.label));
  } catch (e) {
    return res.status(400).json({ error: (e as Error).message });
  }
  await store.save(job);
  // Already in Zernyx Flow: the note gets the corrected names too
  let flowWarning: string | undefined;
  if (job.flow && "noteId" in job.flow && flowNotesOn()) {
    try {
      await withTimeout(syncSpeakerNames(supabaseAsUser(req.token!), job), 20_000);
      await store.save(job);
    } catch (e) {
      flowWarning = `Names saved here, but Zernyx Flow was not updated: ${(e as Error).message}`;
    }
  }
  res.json({ ...toPublic(job), ...(flowWarning ? { flowWarning } : {}) });
});

// Save the meeting as a note in Zernyx Flow (as the logged-in user). Safe to call again:
// it never makes a second note, it only refreshes the speaker names.
app.post("/notes/:id/flow", requireAuth, async (req: AuthedRequest, res) => {
  const job = store.get(req.params.id);
  if (!job || job.userId !== req.user!.id) return res.status(404).json({ error: "Not found" });
  if (job.status !== "done" || !job.raw) return res.status(409).json({ error: "Notes are not ready yet" });
  if (!flowNotesOn()) return res.status(409).json({ error: "Saving to Zernyx Flow is turned off on this server (ZERNYX_FLOW_NOTES)." });
  let running = flowSaving.get(job.id);
  if (!running) {
    running = withTimeout(saveToFlow(supabaseAsUser(req.token!), req.user!.id, job), 30_000)
      .then(async (saved) => {
        job.flow = saved;
        await store.save(job);
      })
      .finally(() => flowSaving.delete(job.id));
    flowSaving.set(job.id, running);
  }
  try {
    await running;
    res.json(toPublic(job));
  } catch (e) {
    const message = (e as Error).message || "Could not save to Zernyx Flow";
    if (!(job.flow && "noteId" in job.flow)) {
      job.flow = { error: message };
      await store.save(job).catch(() => {});
    }
    console.warn(`[flow] ${job.id}: ${message}`);
    res.status(502).json({ error: message });
  }
});

// The people in the user's current Zernyx Flow workspace (to pick who is in the meeting)
app.get("/flow/people", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const db = supabaseAsUser(req.token!);
    const me = await withTimeout(flowUser(db, req.user!.id), 15_000);
    if (!me) return res.status(404).json({ error: "This login has no Zernyx Flow account" });
    if (!me.organizationId) return res.json({ organizationId: null, people: [] });
    const people = await withTimeout(flowMembers(db, me.organizationId), 15_000);
    res.json({ organizationId: me.organizationId, people: people.map((p) => ({ uid: p.uid, name: p.name || p.email })) });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

// Bad JSON bodies etc.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: number }).status;
  if (status && status < 500) return res.status(status).json({ error: (err as Error).message });
  console.error("[http]", err);
  res.status(500).json({ error: "Server error" });
});

// ---------- Start ----------
const retentionDays = Number(process.env.JOB_RETENTION_DAYS) || 30;
const loaded = await store.load(retentionDays);
const resumed = await queue.resume();
// Uploads with no job (server died mid-upload) are removed
const known = new Set(store.unfinished().map((j) => path.basename(j.input.filePath)));
for (const name of await fs.readdir(UPLOAD_DIR)) if (!known.has(name)) await fs.unlink(path.join(UPLOAD_DIR, name)).catch(() => {});

const port = Number(process.env.PORT) || 8080;
app.listen(port, () => console.log(`notemaker-service listening on :${port} (jobs loaded: ${loaded}, resumed: ${resumed}, Zernyx Flow notes: ${flowNotesOn() ? "on" : "off"})`));
