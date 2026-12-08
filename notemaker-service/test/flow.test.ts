// Zernyx Flow note: built exactly like the online Notetaker's (no database needed)
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildFlowNote, buildReport, flowDueDate, flowSpeakerNames, matchPersonByName, refreshReport, type FlowPerson } from "../src/flow.js";
import { normalizeResult } from "../src/speakers.js";
import type { JobRecord } from "../src/store.js";

const people: FlowPerson[] = [
  { uid: "u-kartik", name: "Kartik Sharma", email: "kartik@x.com" },
  { uid: "u-hardik", name: "Hardik Batwal", email: "hardik@x.com" },
  { uid: "u-priya", name: "Priya Nair", email: "priya@x.com" },
  { uid: "u-aman1", name: "Aman Verma", email: "aman.v@x.com" },
  { uid: "u-aman2", name: "Aman Gupta", email: "aman.g@x.com" },
];

const job = (): JobRecord => ({
  id: "job-1",
  userId: "auth-1",
  status: "done",
  createdAt: "2026-12-07T05:00:00.000Z",
  updatedAt: "2026-12-07T05:10:00.000Z",
  input: {
    title: "Weekly sync",
    attendees: ["Kartik", "Hardik", "Priya"],
    projects: ["Delivery App"],
    requesterName: "Kartik",
    recordedAt: "2026-12-07T05:00:00.000Z", // Monday 10:30 in India
    tzOffset: -330,
    mimeType: "audio/mp4",
    originalName: "m.m4a",
    sizeBytes: 1,
    filePath: "x",
  },
  raw: normalizeResult({
    title: "Delivery app sync",
    purpose: "Speaker 1 and Speaker 2 planned the tracking fix",
    takeaways: [{ title: "Queue", text: "Speaker 2 moves updates to a new queue" }],
    topics: [{ title: "Tracking", points: ["Speaker 2 owns the fix", ""] }, { title: "", points: [] }],
    next_steps: [{ who: "Speaker 2", items: ["Fix the queue"] }],
    action_items: [
      { text: "Move location updates to a separate queue", who: "Speaker 2", due: "Wednesday", t: "00:25", project: "delivery app", description: "Updates arrive 30 s late; Speaker 2 found the queue is the cause." },
      { text: "", who: "Speaker 1", due: "", t: "", project: "", description: "" },
      { text: "Add a server check against double charges", who: "Speaker 2", due: "Monday", t: "1:02:03", project: "", description: "" },
      { text: "Send the client update", who: "Speaker 3", due: "", t: "02:00", project: "Unknown", description: "Every Friday." },
    ],
    weekly_deliverables: [{ text: "Smooth map animation", who: "Speaker 3", project: "Delivery App" }],
    decisions: [{ text: "Launch on the 25th", t: "02:13" }],
    questions_yours: ["Can Speaker 2 fix it?"],
    questions_theirs: [],
    transcript: [
      { t: "00:00", speaker: "Speaker 1", text: "Hardik, the backend status?" },
      { t: "00:09", speaker: "Speaker 2", text: "Sure Kartik." },
      { t: "62:03", speaker: "Speaker 3", text: "Bye." },
      { t: "62:05", speaker: "Speaker 3", text: "  " },
    ],
    speakers: [
      { label: "Speaker 1", name: "Kartik", basis: "answered", evidence: "" },
      { label: "Speaker 2", name: "Hardik", basis: "answered", evidence: "" },
      { label: "Speaker 3", name: "Priya", basis: "guess", evidence: "" },
    ],
  }),
  speakerNames: { "Speaker 1": "Kartik", "Speaker 2": "Hardik" }, // Speaker 3 not confirmed
});

const user = { id: "flow-user-1", name: "Kartik Sharma", email: "kartik@x.com", organizationId: "acme" };
const projects = [{ id: "p-1", name: "Delivery App" }];

test("flow: the note has the online Notetaker's fields, in person, private, owned by the user", () => {
  const row = buildFlowNote(job(), user, people, projects);
  assert.equal(row.id, "job-1"); // same id on every save: never a second note
  assert.equal(row.organization_id, "acme");
  assert.equal(row.created_by, "flow-user-1");
  assert.equal(row.mode, "IN_PERSON");
  assert.equal(row.status, "STOPPED");
  assert.equal(row.access_scope, "PRIVATE");
  assert.equal(row.title, "Weekly sync"); // the title typed in the app wins, like online
  for (const k of ["key_points", "marks", "action_item_task_ids", "linked_task_ids", "shared_with"]) assert.deepEqual(row[k], [], k);
  assert.equal(row.starred, false);
  assert.equal(row.project_id, null);
});

test("flow: transcript, decisions and items keep labels (Zernyx Flow names them); the summary block has names", () => {
  const row = buildFlowNote(job(), user, people, projects) as any;
  assert.deepEqual(row.turns, [
    { speaker: "Speaker 1", text: "Hardik, the backend status?", t: 0 },
    { speaker: "Speaker 2", text: "Sure Kartik.", t: 9 },
    { speaker: "Speaker 3", text: "Bye.", t: 3723 },
  ]);
  assert.equal(row.transcript, "Speaker 1: Hardik, the backend status?\nSpeaker 2: Sure Kartik.\nSpeaker 3: Bye.");
  assert.equal(row.duration_sec, 3723);
  assert.deepEqual(row.decisions, [{ text: "Launch on the 25th", t: 133 }]);
  assert.equal(row.action_items[0].who, "Speaker 2");
  assert.deepEqual(row.speaker_names, { "Speaker 1": { name: "Kartik", uid: "u-kartik" }, "Speaker 2": { name: "Hardik", uid: "u-hardik" } });

  const r = row.meeting_report;
  assert.equal(r.purpose, "Kartik and Hardik planned the tracking fix");
  assert.equal(row.summary, r.purpose);
  assert.equal(r.takeaways[0].text, "Hardik moves updates to a new queue");
  assert.deepEqual(r.topics, [{ title: "Tracking", points: ["Hardik owns the fix"] }]);
  assert.deepEqual(r.nextSteps, [{ who: "Hardik", items: ["Fix the queue"] }]);
  assert.equal(r.actionItems[0].who, "Hardik");
  assert.equal(r.actionItems[2].who, "Speaker 3"); // not confirmed: stays a label until named
  assert.deepEqual(r.questions, { yours: ["Can Hardik fix it?"], theirs: [] });
  assert.deepEqual(row.questions, ["Can Hardik fix it?"]);
  assert.deepEqual(r.attendees, ["Kartik", "Hardik", "Priya"]);
  assert.deepEqual(r.weeklyDeliverables, [{ text: "Smooth map animation", who: "Speaker 3" }]);
});

test("flow: action items line up with the summary (mt-1…), with project, description and due date", () => {
  const row = buildFlowNote(job(), user, people, projects) as any;
  const items = row.action_items;
  assert.deepEqual(items.map((a: any) => a.id), ["mt-1", "mt-2", "mt-3", "wd-1"]); // the empty one is dropped, like online
  assert.equal(row.meeting_report.actionItems.length, 3);
  assert.equal(row.meeting_report.actionItems[1].text, items[1].text); // mt-2 is report item 2 (Zernyx Flow edits both)
  assert.equal(items[0].project, "Delivery App");
  assert.equal(items[0].projectId, "p-1");
  assert.equal(items[2].project, ""); // "Unknown" is not one of the projects
  assert.equal(items[2].projectId, null);
  // descriptions get names (Zernyx Flow does not name them)
  assert.equal(items[0].description, "Updates arrive 30 s late; Hardik found the queue is the cause.");
  assert.equal("description" in items[1], false);
  assert.equal(items[0].kind, "TASK");
  assert.equal(items[3].kind, "DELIVERABLE");
  assert.equal(items[3].projectId, "p-1");
  // due: Wednesday 9:00 in India = 03:30 UTC; "Monday" said on a Monday = next Monday
  assert.equal(items[0].dueDate, "2026-12-09T03:30:00.000Z");
  assert.equal(items[1].dueDate, "2026-12-14T03:30:00.000Z");
  assert.equal("dueDate" in items[2], false); // nothing said: Zernyx Flow leaves it empty
});

test("flow: due dates use the recorder's day and 9:00 local, like Zernyx Flow", () => {
  // 23:00 Sunday in India is still Sunday there (17:30 UTC)
  const sundayNight = new Date("2026-12-06T17:30:00.000Z");
  assert.equal(flowDueDate("tomorrow", sundayNight, -330), "2026-12-07T03:30:00.000Z");
  assert.equal(flowDueDate("Friday", sundayNight, 0), "2026-12-11T09:00:00.000Z");
  assert.equal(flowDueDate("", sundayNight, -330), undefined);
  assert.equal(flowDueDate("Friday", sundayNight, undefined), undefined); // no time zone: Zernyx Flow reads the words
});

test("flow: a name means one teammate or nobody (same rules as Zernyx Flow)", () => {
  assert.equal(matchPersonByName(people, "Hardik"), "u-hardik");
  assert.equal(matchPersonByName(people, "hardik batwal"), "u-hardik");
  assert.equal(matchPersonByName(people, "Kartik Sir"), "u-kartik");
  assert.equal(matchPersonByName(people, "Aman"), null); // two Amans: nobody
  assert.equal(matchPersonByName(people, "Speaker 2"), null);
  assert.equal(matchPersonByName(people, "Rohan"), null);
  assert.deepEqual(flowSpeakerNames({ "Speaker 4": "Rohan", "Speaker 5": " " }, people), { "Speaker 4": { name: "Rohan", uid: null } });
});

test("flow: renaming rebuilds the summary from the labels: never mixes up people, keeps Zernyx Flow edits", () => {
  const j = job();
  j.speakerNames = { "Speaker 1": "Kartik", "Speaker 2": "Hardik", "Speaker 3": "Rohan" };
  const raw = j.raw!;
  const att = j.input.attendees;
  const v1 = buildReport(raw, j.speakerNames, att);
  assert.equal(v1.purpose, "Kartik and Hardik planned the tracking fix");
  // someone edits a takeaway in Zernyx Flow
  const stored = structuredClone(v1);
  stored.takeaways[0].text = "Edited in Zernyx Flow by hand";
  // the app renames Speaker 1 to Rohan (same name as Speaker 3!) ...
  const n2 = { ...j.speakerNames, "Speaker 1": "Rohan" };
  const v2 = refreshReport(stored, v1, buildReport(raw, n2, att)) as typeof v1;
  assert.equal(v2.purpose, "Rohan and Hardik planned the tracking fix");
  assert.equal(v2.takeaways[0].text, "Edited in Zernyx Flow by hand"); // edit kept
  assert.equal(v2.actionItems[2].who, "Rohan"); // Speaker 3's own task
  // ... and back: Speaker 3 (the real Rohan) must stay Rohan
  const v3 = refreshReport(v2, buildReport(raw, n2, att), buildReport(raw, j.speakerNames, att)) as typeof v1;
  assert.equal(v3.purpose, "Kartik and Hardik planned the tracking fix");
  assert.equal(v3.actionItems[2].who, "Rohan");
  assert.equal(v3.takeaways[0].text, "Edited in Zernyx Flow by hand");
  assert.deepEqual(v3.nextSteps, v1.nextSteps);
  // clearing a name brings the label back
  const v4 = refreshReport(v3, buildReport(raw, j.speakerNames, att), buildReport(raw, { "Speaker 2": "Hardik", "Speaker 3": "Rohan" }, att)) as typeof v1;
  assert.equal(v4.purpose, "Speaker 1 and Hardik planned the tracking fix");
});
