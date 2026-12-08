// Wires the outbox to the phone: AsyncStorage for the list, the app's document folder for the
// audio (the cache folder can be cleared by the OS, the document folder can't).
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, File, Paths } from "expo-file-system";

import { ApiError, sendToFlow, uploadRecording, waitForJob } from "./api";
import { Outbox, newClientId, type OutboxEntry } from "./outboxCore";

export type { OutboxEntry } from "./outboxCore";

const KEY = "notemaker.outbox.v1";

export const outbox = new Outbox({
  load: () => AsyncStorage.getItem(KEY),
  persist: (json) => AsyncStorage.setItem(KEY, json),
  upload: (e) =>
    uploadRecording({
      uri: e.uri,
      clientId: e.clientId,
      name: e.name,
      mimeType: e.mimeType,
      title: e.title,
      attendees: e.attendees,
      recordedAt: e.recordedAt,
      tzOffset: new Date(e.recordedAt).getTimezoneOffset(),
    }),
  wait: async (jobId, onTick) => {
    const job = await waitForJob(jobId, onTick);
    // Like the online Notetaker: the notes go to Zernyx Flow by themselves. If that fails here,
    // the notes screen shows it and offers "Save to Zernyx Flow" again.
    if (job.status === "done" && !(job.result?.flow && "noteId" in job.result.flow)) await sendToFlow(jobId).catch(() => {});
    return job;
  },
  deleteFile: async (uri) => {
    if (Platform.OS === "web") return;
    const f = new File(uri);
    if (f.exists) f.delete();
  },
  isRetryable: (err) => err instanceof ApiError && err.retryable,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});

function extOf(name: string, mimeType: string) {
  const m = name.match(/\.[a-z0-9]{1,5}$/i);
  if (m) return m[0].toLowerCase();
  return mimeType.startsWith("video/") ? ".mp4" : ".m4a";
}

/**
 * Keep a meeting safe on the phone before anything touches the network.
 * Native: copied into <documents>/meetings/. Web: blob URLs can't be kept, so the browser
 * version only works while the tab stays open.
 */
export async function saveMeeting(input: {
  uri: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  title: string;
  attendees: string[];
  recordedAt?: string;
}): Promise<OutboxEntry> {
  const clientId = newClientId();
  const mimeType = input.mimeType || "audio/mp4";
  const name = input.name || "meeting.m4a";
  let uri = input.uri;
  if (Platform.OS !== "web") {
    const dir = new Directory(Paths.document, "meetings");
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const dest = new File(dir, `${clientId}${extOf(name, mimeType)}`);
    await new File(input.uri).copy(dest);
    uri = dest.uri;
  }
  return outbox.add({
    clientId,
    uri,
    name,
    mimeType,
    sizeBytes: input.sizeBytes,
    title: input.title,
    attendees: input.attendees,
    recordedAt: input.recordedAt || new Date().toISOString(),
  });
}
