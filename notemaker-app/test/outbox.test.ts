// Run: npm test  (uses node:test; tsx comes from ../notemaker-service)
import { test } from "node:test";
import assert from "node:assert/strict";

import { Outbox, type OutboxDeps, type OutboxEntry } from "../src/outboxCore.ts";

class NetErr extends Error { constructor(public retryable: boolean, public status = 0) { super(retryable ? "No connection" : "Bad request"); } }

function harness(opts: {
  upload?: (e: OutboxEntry, call: number) => Promise<string>;
  wait?: (jobId: string, call: number) => Promise<{ status: string; error?: string }>;
  stored?: string | null;
} = {}) {
  let stored: string | null = opts.stored ?? null;
  const uploads: string[] = [];
  const deleted: string[] = [];
  let waits = 0;
  const deps: OutboxDeps = {
    load: async () => stored,
    persist: async (json) => { await new Promise((r) => setTimeout(r, Math.random() * 3)); stored = json; },
    upload: async (e) => { uploads.push(e.clientId); return opts.upload ? opts.upload(e, uploads.length) : `job-${uploads.length}`; },
    wait: async (jobId) => { waits++; return opts.wait ? opts.wait(jobId, waits) : { status: "done" }; },
    deleteFile: async (uri) => { deleted.push(uri); },
    isRetryable: (e) => e instanceof NetErr && e.retryable,
    sleep: async () => {},
  };
  return { box: new Outbox(deps), uploads, deleted, stored: () => (stored ? JSON.parse(stored) as OutboxEntry[] : []), get waits() { return waits; } };
}

const meeting = (id: string) => ({ clientId: id, uri: `file:///m/${id}.m4a`, name: "meeting.m4a", mimeType: "audio/mp4", title: "Sync", attendees: ["A"], recordedAt: "2026-12-07T10:00:00Z" });

test("happy path: upload once, wait, delete the local file, saved as done", async () => {
  const h = harness();
  await h.box.add(meeting("m1"));
  const e = await h.box.process("m1");
  assert.equal(e.state, "done");
  assert.equal(e.jobId, "job-1");
  assert.deepEqual(h.uploads, ["m1"]);
  assert.deepEqual(h.deleted, ["file:///m/m1.m4a"]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.stored()[0].state, "done"); // last write wins, not an older one
});

test("offline: keeps the recording, retries with the same clientId, finishes when back online", async () => {
  let online = false;
  const h = harness({ upload: async () => { if (!online) throw new NetErr(true); return "job-x"; } });
  await h.box.add(meeting("m2"));
  const e = await h.box.process("m2");
  assert.equal(e.state, "saved");
  assert.match(e.error!, /Waiting for connection/);
  assert.equal(h.deleted.length, 0);
  assert.equal(h.uploads.length, 5); // 1 + 4 backoff retries
  online = true;
  await h.box.resumeAll();
  assert.equal(h.box.get("m2")!.state, "done");
  assert.ok(h.uploads.every((id) => id === "m2"));
  assert.deepEqual(h.deleted, ["file:///m/m2.m4a"]);
});

test("a rejected file (400) stops at once with the server's reason", async () => {
  const h = harness({ upload: async () => { throw new NetErr(false, 400); } });
  await h.box.add(meeting("m3"));
  const e = await h.box.process("m3");
  assert.equal(e.state, "error");
  assert.equal(e.error, "Bad request");
  assert.equal(h.uploads.length, 1);
  assert.equal(h.deleted.length, 0);
});

test("tapping twice never uploads twice", async () => {
  const h = harness({ upload: async () => { await new Promise((r) => setTimeout(r, 20)); return "j"; } });
  await h.box.add(meeting("m4"));
  const [a, b] = await Promise.all([h.box.process("m4"), h.box.process("m4"), h.box.resumeAll()]);
  assert.equal(a, b);
  assert.equal(h.uploads.length, 1);
});

test("app killed mid-upload: on restart it goes back to saved and is uploaded", async () => {
  const crashed: OutboxEntry[] = [
    { ...meeting("m5"), state: "uploading", attempts: 1, createdAt: "2026-12-07T10:00:00Z" },
    { ...meeting("m6"), state: "uploading", jobId: "job-old", attempts: 1, createdAt: "2026-12-07T10:00:00Z" },
  ];
  const h = harness({ stored: JSON.stringify(crashed) });
  await h.box.init();
  assert.equal(h.box.get("m5")!.state, "saved");
  assert.equal(h.box.get("m6")!.state, "processing");
  await h.box.resumeAll();
  assert.deepEqual(h.uploads, ["m5"]); // m6 already had a job: only polled
  assert.equal(h.box.get("m5")!.state, "done");
  assert.equal(h.box.get("m6")!.state, "done");
});

test("server lost the job (404): the recording is uploaded once more", async () => {
  const h = harness({ wait: async (_id, n) => { if (n === 1) throw new NetErr(false, 404); return { status: "done" }; } });
  await h.box.add(meeting("m7"));
  const e = await h.box.process("m7");
  assert.equal(e.state, "done");
  assert.equal(h.uploads.length, 2);
});

test("404 twice does not loop forever", async () => {
  const h = harness({ wait: async () => { throw new NetErr(false, 404); } });
  await h.box.add(meeting("m7b"));
  const e = await h.box.process("m7b");
  assert.equal(e.state, "error");
  assert.equal(h.uploads.length, 2);
});

test("notes failed on the server: Try again makes a NEW job (new clientId) and keeps the file until done", async () => {
  const h = harness({ wait: async (_id, n) => (n === 1 ? { status: "error", error: "Gemini busy" } : { status: "done" }) });
  await h.box.add(meeting("m8"));
  const first = await h.box.process("m8");
  assert.equal(first.state, "error");
  assert.equal(first.error, "Gemini busy");
  assert.equal(h.deleted.length, 0);
  const again = await h.box.retry("m8");
  assert.equal(again.state, "done");
  assert.equal(h.uploads.length, 2);
  assert.notEqual(h.uploads[1], "m8"); // fresh clientId so the server doesn't return the failed job
  assert.equal(h.deleted.length, 1);
});

test("connection drops while waiting: stays processing, resumes later without re-uploading", async () => {
  let up = false;
  const h = harness({ wait: async () => { if (!up) throw new NetErr(true); return { status: "done" }; } });
  await h.box.add(meeting("m9"));
  const e = await h.box.process("m9");
  assert.equal(e.state, "processing");
  up = true;
  await h.box.resumeAll();
  assert.equal(h.box.get("m9")!.state, "done");
  assert.equal(h.uploads.length, 1);
});

test("remove deletes the file; corrupt storage doesn't crash the app", async () => {
  const h = harness({ stored: "{oops" });
  await h.box.init();
  assert.deepEqual(h.box.list(), []);
  await h.box.add(meeting("m10"));
  await h.box.remove("m10");
  assert.deepEqual(h.box.list(), []);
  assert.deepEqual(h.deleted, ["file:///m/m10.m4a"]);
});
