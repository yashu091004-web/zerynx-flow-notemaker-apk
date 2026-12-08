// Run: npm test   (node:test + tsx, no extra packages)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { applyNames, canonicalizeLabels, initialNames, matchAttendee, mergeNames, normalizeResult } from "../src/speakers.js";
import { resolveMimeType, isMedia } from "../src/media.js";
import { FileJobStore, type JobRecord } from "../src/store.js";
import { JobQueue, toPublic } from "../src/jobs.js";
import type { MeetingResult } from "../src/gemini.js";

const sample = (): MeetingResult =>
  normalizeResult({
    title: "Sprint sync",
    purpose: "Plan the release with speaker 1 and Speaker2",
    takeaways: [{ title: "Release", text: "Speaker 2 owns the release" }],
    topics: [],
    next_steps: [{ who: "Speaker 2", items: ["Ship build"] }],
    action_items: [
      { text: "Ship build", who: "Speaker 2", due: "Friday", t: "01:10", project: "" },
      { text: "Email client", who: "Priya", due: "", t: "02:00", project: "" },
      { text: "Clean board", who: "", due: "", t: "03:00", project: "" },
    ],
    weekly_deliverables: [],
    decisions: [{ text: "Speaker 3 approved the date", t: "04:00" }],
    questions_yours: [],
    questions_theirs: [],
    transcript: [
      { t: "00:01", speaker: "Speaker 1", text: "Hardik, can you ship it?" },
      { t: "00:04", speaker: "SPEAKER_02", text: "Yes, by Friday." },
      { t: "00:09", speaker: "Speaker 3", text: "Approved." },
    ],
    speakers: [
      { label: "Speaker 1", name: "", evidence: "" },
      { label: "speaker 2", name: "hardik", basis: "answered", evidence: "addressed as Hardik, answers" },
      { label: "Speaker 3", name: "Kartik", basis: "guess", evidence: "only name left" },
    ],
  });

test("labels are normalised in every spelling", () => {
  assert.equal(canonicalizeLabels("speaker 1, Speaker2, SPEAKER_03, speaker-04"), "Speaker 1, Speaker 2, Speaker 3, Speaker 4");
  const r = sample();
  assert.equal(r.transcript[1].speaker, "Speaker 2");
  // Speaker 3 spoke but Gemini didn't list it: it is added
  assert.deepEqual(r.speakers.map((s) => s.label), ["Speaker 1", "Speaker 2", "Speaker 3"]);
});

test("normalizeResult survives missing / wrong fields", () => {
  const r = normalizeResult({ title: 5, transcript: "nope", action_items: [{ text: "x" }] });
  assert.equal(r.title, "5");
  assert.deepEqual(r.transcript, []);
  assert.deepEqual(r.action_items, [{ text: "x", who: "", due: "", t: "", project: "", description: "" }]);
  assert.deepEqual(r.speakers, []);
  assert.equal(normalizeResult(null).title, "Meeting notes");
});

test("suggested names snap to the attendee list", () => {
  const people = ["Kartik", "Hardik Shah", "Yashika"];
  assert.equal(matchAttendee("hardik", people), "Hardik Shah");
  assert.equal(matchAttendee("YASHIKA", people), "Yashika");
  assert.equal(matchAttendee("Priya", people), "Priya");
  assert.equal(matchAttendee("  ", people), "");
  assert.deepEqual(initialNames(sample(), people), { "Speaker 2": "Hardik Shah" }); // the guess for Speaker 3 is NOT applied
  // a name without a basis is treated as a guess, never as certain
  const noBasis = normalizeResult({ speakers: [{ label: "Speaker 1", name: "Kartik" }, { label: "Speaker 2", name: "", basis: "introduced" }] });
  assert.deepEqual(noBasis.speakers.map((x) => x.basis), ["guess", "unknown"]);
  assert.deepEqual(initialNames(noBasis, people), {});
});

test("applyNames swaps labels everywhere and leaves unknown voices as labels", () => {
  const r = applyNames(sample(), { "Speaker 2": "Hardik", "Speaker 3": "Kartik" });
  assert.equal(r.transcript[1].speaker, "Hardik");
  assert.equal(r.transcript[0].speaker, "Speaker 1");
  assert.equal(r.action_items[0].who, "Hardik");
  assert.equal(r.action_items[1].who, "Priya");
  assert.equal(r.next_steps[0].who, "Hardik");
  assert.equal(r.takeaways[0].text, "Hardik owns the release");
  assert.equal(r.decisions[0].text, "Kartik approved the date");
  assert.equal(r.purpose, "Plan the release with Speaker 1 and Hardik");
  // "Speaker 12" must not be touched by the name for "Speaker 1"
  const r2 = applyNames(normalizeResult({ transcript: [{ t: "", speaker: "Speaker 12", text: "" }] }), { "Speaker 1": "A" });
  assert.equal(r2.transcript[0].speaker, "Speaker 12");
  // speakers list keeps labels
  assert.equal(r.speakers[1].label, "Speaker 2");
});

test("mergeNames validates corrections", () => {
  const known = ["Speaker 1", "Speaker 2"];
  assert.deepEqual(mergeNames({}, { "speaker 1": " Kartik " }, known), { "Speaker 1": "Kartik" });
  assert.deepEqual(mergeNames({ "Speaker 1": "Kartik" }, { "Speaker 1": "" }, known), {});
  assert.throws(() => mergeNames({}, { "Speaker 9": "X" }, known), /Unknown speaker/);
  assert.throws(() => mergeNames({}, { "Speaker 1": 3 }, known), /must be text/);
  assert.throws(() => mergeNames({}, { "Speaker 1": "Speaker 2" }, known), /not a person/);
  assert.throws(() => mergeNames({}, ["x"], known), /must be an object/);
  assert.throws(() => mergeNames({}, undefined, known), /must be an object/);
});

test("mime types", () => {
  assert.equal(resolveMimeType({ mimetype: "application/octet-stream", originalname: "a.MP4" }), "video/mp4");
  assert.equal(resolveMimeType({ mimetype: "audio/x-m4a", originalname: "a.m4a" }), "audio/mp4");
  assert.equal(resolveMimeType({ mimetype: "audio/webm;codecs=opus", originalname: "" }), "audio/webm");
  assert.equal(resolveMimeType({ mimetype: "application/octet-stream", originalname: "a.txt" }), "application/octet-stream");
  for (const t of ["video/mp4", "video/webm", "audio/mpeg", "audio/wav", "audio/mp4"]) assert.ok(isMedia(resolveMimeType({ mimetype: t })));
  assert.ok(!isMedia("text/plain"));
});

// ---------- store + queue ----------
async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "notemaker-test-"));
}
async function newJob(dir: string, id: string, extra: Partial<JobRecord> = {}): Promise<JobRecord> {
  const filePath = path.join(dir, `${id}.audio`);
  await fs.writeFile(filePath, "fake");
  const now = new Date().toISOString();
  return {
    id, userId: "u1", status: "queued", createdAt: now, updatedAt: now,
    input: { attendees: ["Hardik"], projects: [], requesterName: "Me", recordedAt: "2026-12-07T10:00:00Z", mimeType: "audio/mp4", originalName: "m.m4a", sizeBytes: 4, filePath },
    ...extra,
  };
}

test("store saves atomically and reloads; old finished jobs are dropped", async () => {
  const dir = await tmpDir();
  const s1 = new FileJobStore(dir);
  await s1.load(30);
  const j = await newJob(dir, "a", { clientId: "c1" });
  await Promise.all([s1.save(j), s1.save({ ...j, title: "x" } as any), s1.save(j)]);
  const old = await newJob(dir, "old", { status: "done" });
  await s1.save(old);
  // backdate the finished job on disk
  const p = path.join(dir, "old.json");
  await fs.writeFile(p, JSON.stringify({ ...old, updatedAt: "2020-01-01T00:00:00Z" }));
  await fs.writeFile(path.join(dir, "junk.json.1.tmp"), "{");
  await fs.writeFile(path.join(dir, "broken.json"), "{not json");

  const s2 = new FileJobStore(dir);
  assert.equal(await s2.load(30), 1);
  assert.equal(s2.get("a")?.clientId, "c1");
  assert.equal(s2.findByClientId("u1", "c1")?.id, "a");
  assert.equal(s2.findByClientId("u2", "c1"), undefined);
  assert.equal(s2.get("old"), undefined);
  assert.ok(!(await fs.readdir(dir)).some((n) => n.endsWith(".tmp")));
});

const fakeResult = () => sample();

test("queue: runs jobs, respects concurrency, deletes audio, names speakers", async () => {
  const dir = await tmpDir();
  const store = new FileJobStore(dir);
  await store.load(30);
  let running = 0, peak = 0;
  const analyze = async () => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 30));
    running--;
    return fakeResult();
  };
  const q = new JobQueue(store, analyze as any, 2);
  const jobs = await Promise.all(["1", "2", "3", "4", "5"].map((id) => newJob(dir, id)));
  for (const j of jobs) { await store.save(j); q.enqueue(j.id); }
  q.enqueue("1"); // duplicate enqueue is harmless
  await q.idle();
  assert.equal(peak, 2);
  for (const j of jobs) {
    const done = store.get(j.id)!;
    assert.equal(done.status, "done");
    await assert.rejects(fs.stat(j.input.filePath)); // audio removed
    const pub = toPublic(done);
    assert.equal(pub.result!.actionItems[0].who, "Hardik"); // from attendee list
    assert.equal(pub.result!.actionItems[0].dueDate, "2026-12-11"); // "Friday" after Mon 7 Dec 2026
    assert.deepEqual(pub.result!.speakers.map((s) => [s.label, s.name, s.suggestion, s.confirmed]), [
      ["Speaker 1", "", "", false], ["Speaker 2", "Hardik", "", true], ["Speaker 3", "", "Kartik", false],
    ]);
    assert.equal(pub.result!.meeting.decisions[0].text, "Speaker 3 approved the date"); // guess not used in the notes
  }
});

test("queue: a failure becomes a clear error and the audio is still removed", async () => {
  const dir = await tmpDir();
  const store = new FileJobStore(dir);
  await store.load(30);
  const q = new JobQueue(store, (async () => { throw new Error("Gemini exploded"); }) as any, 1);
  const j = await newJob(dir, "f");
  await store.save(j);
  q.enqueue("f");
  await q.idle();
  assert.equal(store.get("f")!.status, "error");
  assert.deepEqual(toPublic(store.get("f")!).error, "Gemini exploded");
  assert.equal(toPublic(store.get("f")!).result, undefined);
  await assert.rejects(fs.stat(j.input.filePath));
});

test("queue: unfinished jobs resume after restart; lost audio becomes an error", async () => {
  const dir = await tmpDir();
  const s1 = new FileJobStore(dir);
  await s1.load(30);
  const a = await newJob(dir, "keep", { status: "processing" });
  const b = await newJob(dir, "lost", { status: "queued" });
  await s1.save(a); await s1.save(b);
  await fs.unlink(b.input.filePath);

  const s2 = new FileJobStore(dir); // "restart"
  await s2.load(30);
  const q = new JobQueue(s2, (async () => fakeResult()) as any, 1);
  assert.equal(await q.resume(), 1);
  await q.idle();
  assert.equal(s2.get("keep")!.status, "done");
  assert.equal(s2.get("lost")!.status, "error");
  assert.match(s2.get("lost")!.error!, /upload it again/);
});

test("toPublic hides queued as processing", async () => {
  const dir = await tmpDir();
  const j = await newJob(dir, "q");
  assert.equal(toPublic(j).status, "processing");
  assert.equal(toPublic(j).result, undefined);
});

test("due dates said in meetings", async () => {
  const { toDueDate } = await import("../src/dates.js");
  const monday = new Date("2026-12-07T10:00:00+05:30");
  const cases: [string, string | null][] = [
    ["this week", "2026-12-11"], ["by end of week", "2026-12-11"], ["end of the week", "2026-12-11"],
    ["Friday", "2026-12-11"], ["tomorrow morning", "2026-12-08"], ["kal", "2026-12-08"],
    ["EOD", "2026-12-07"], ["next week", "2026-12-14"], ["15th", "2026-12-15"], ["", null],
    ["Monday", "2026-12-14"], ["by Monday", "2026-12-14"], ["Wednesday", "2026-12-09"], ["today", "2026-12-07"],
  ];
  for (const [said, want] of cases) assert.equal(toDueDate(said, monday), want, said);
});

// The exact error Gemini returned during the crash test
const busy = () => Object.assign(new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'), {});

test("errors: busy Gemini is retryable and gets a plain message", async () => {
  const { isTransient, friendlyError } = await import("../src/errors.js");
  assert.ok(isTransient(busy()));
  assert.ok(isTransient(Object.assign(new Error("x"), { status: 429 })));
  assert.ok(isTransient(new Error("fetch failed")));
  assert.ok(!isTransient(Object.assign(new Error("bad"), { status: 400 })));
  assert.equal(friendlyError(busy()), "The AI service is busy right now. Please try again in a few minutes.");
  assert.match(friendlyError(new Error("getaddrinfo ENOTFOUND x")), /network problem/);
  assert.equal(friendlyError(new Error("The meeting is too long")), "The meeting is too long");
  assert.doesNotMatch(friendlyError(new Error('{"error":{"code":400}}')), /^\{/);
});

test("queue: Gemini busy -> keeps the recording and retries the whole job later", async () => {
  const dir = await tmpDir();
  const store = new FileJobStore(dir);
  await store.load(30);
  let calls = 0;
  const analyze = async () => { calls++; if (calls < 3) throw busy(); return sample(); };
  const q = new JobQueue(store, analyze as any, 1, undefined, [20, 20]);
  const j = await newJob(dir, "r1");
  await store.save(j);
  q.enqueue("r1");
  await new Promise((r) => setTimeout(r, 5));
  await fs.stat(j.input.filePath); // still there between attempts
  await q.idle();
  assert.equal(calls, 3);
  assert.equal(store.get("r1")!.status, "done");
  assert.equal(store.get("r1")!.attempts, 3);
  await assert.rejects(fs.stat(j.input.filePath));
});

test("queue: still busy after all retries -> clear error, recording removed", async () => {
  const dir = await tmpDir();
  const store = new FileJobStore(dir);
  await store.load(30);
  let calls = 0;
  const q = new JobQueue(store, (async () => { calls++; throw busy(); }) as any, 1, undefined, [10, 10]);
  const j = await newJob(dir, "r2");
  await store.save(j);
  q.enqueue("r2");
  await q.idle();
  assert.equal(calls, 3);
  assert.equal(store.get("r2")!.status, "error");
  assert.equal(store.get("r2")!.error, "The AI service is busy right now. Please try again in a few minutes.");
  await assert.rejects(fs.stat(j.input.filePath));
});

test("queue: a bad file is not retried", async () => {
  const dir = await tmpDir();
  const store = new FileJobStore(dir);
  await store.load(30);
  let calls = 0;
  const q = new JobQueue(store, (async () => { calls++; throw Object.assign(new Error("Gemini could not process the audio/video file"), { status: 400 }); }) as any, 1, undefined, [10, 10]);
  await store.save(await newJob(dir, "r3"));
  q.enqueue("r3");
  await q.idle();
  assert.equal(calls, 1);
  assert.equal(store.get("r3")!.error, "Gemini could not process the audio/video file");
});

test("a label in the name field is treated as no name", () => {
  const r = normalizeResult({ speakers: [{ label: "Speaker 1", name: "Speaker 1", basis: "introduced", evidence: "" }] });
  assert.deepEqual([r.speakers[0].name, r.speakers[0].basis], ["", "unknown"]);
});
