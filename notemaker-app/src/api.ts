import { Platform } from "react-native";
import { supabase } from "./supabase";

const API_URL = (process.env.EXPO_PUBLIC_API_URL || "").replace(/\/$/, "");

export type ActionItem = {
  id: string;
  text: string;
  who: string;
  due: string;
  dueDate: string | null;
  project: string;
  description: string;
  kind: "TASK" | "DELIVERABLE";
};

/** The meeting's note in Zernyx Flow (where the tasks are reviewed and created), or why saving it failed. */
export type FlowState = { noteId: string; organizationId: string; savedAt: string } | { error: string };

// name = used in the notes; suggestion = the AI's guess, only used once the user saves it
export type Speaker = { label: string; name: string; suggestion: string; basis: string; evidence: string; confirmed: boolean };

export type NoteJob = {
  id: string;
  clientId?: string;
  status: "processing" | "done" | "error";
  createdAt?: string;
  error?: string;
  flowWarning?: string; // names saved here but not yet in Zernyx Flow
  result?: {
    title: string;
    summary: string;
    actionItems: ActionItem[];
    speakers: Speaker[];
    flow?: FlowState;
    meeting: {
      takeaways: { title: string; text: string }[];
      decisions: { text: string; t: string }[];
      next_steps: { who: string; items: string[] }[];
      transcript: { t: string; speaker: string; text: string }[];
    };
  };
};

/** retryable = network down, server busy/restarting; not retryable = the request itself is wrong. */
export class ApiError extends Error {
  constructor(message: string, public status: number, public retryable: boolean) {
    super(message);
  }
}

const isRetryableStatus = (s: number) => s === 0 || s === 408 || s === 429 || s >= 500;

async function authHeader(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new ApiError("Please log in again", 401, false);
  return { Authorization: `Bearer ${token}` };
}

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 60_000): Promise<T> {
  const headers = { ...(init.headers as Record<string, string>), ...(await authHeader()) };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { ...init, headers, signal: ctrl.signal });
  } catch {
    throw new ApiError("No connection to the server", 0, true);
  } finally {
    clearTimeout(timer);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error || `Request failed (${res.status})`, res.status, isRetryableStatus(res.status));
  return body as T;
}

export type UploadInput = {
  uri: string;
  clientId: string; // same id on every retry, so the server never makes two jobs for one meeting
  name?: string;
  mimeType?: string;
  title: string;
  attendees: string[];
  recordedAt: string;
  tzOffset?: number; // Date.getTimezoneOffset() where it was recorded, for due dates
};

export async function uploadRecording(u: UploadInput): Promise<string> {
  const name = u.name || "meeting.m4a";
  const type = u.mimeType || "audio/mp4";
  const form = new FormData();
  // text fields first, file last
  form.append("clientId", u.clientId);
  form.append("attendees", JSON.stringify(u.attendees));
  form.append("recordedAt", u.recordedAt);
  if (u.tzOffset !== undefined) form.append("tzOffset", String(u.tzOffset));
  if (u.title) form.append("title", u.title);
  if (Platform.OS === "web") {
    // In the browser, FormData needs a real Blob; recordings and picked files are blob: URLs
    const blob = await (await fetch(u.uri)).blob();
    form.append("audio", new Blob([blob], { type }), name);
  } else {
    // React Native's FormData accepts { uri, name, type } for files
    form.append("audio", { uri: u.uri, name, type } as any);
  }
  // Big files on slow networks: allow up to 30 minutes for the upload itself
  const body = await request<{ jobId: string }>("/notes", { method: "POST", body: form }, 30 * 60_000);
  return body.jobId;
}

export function getJob(id: string): Promise<NoteJob> {
  return request<NoteJob>(`/notes/${encodeURIComponent(id)}`);
}

/** Save the meeting as a note in Zernyx Flow. Safe to call again: never makes a second note. */
export function sendToFlow(id: string): Promise<NoteJob> {
  return request<NoteJob>(`/notes/${encodeURIComponent(id)}/flow`, { method: "POST" });
}

export type FlowPerson = { uid: string; name: string };

/** People in the user's current Zernyx Flow workspace. */
export function getFlowPeople(): Promise<{ organizationId: string | null; people: FlowPerson[] }> {
  return request(`/flow/people`, {}, 20_000);
}

export function renameSpeakers(id: string, names: Record<string, string>): Promise<NoteJob> {
  return request<NoteJob>(`/notes/${encodeURIComponent(id)}/speakers`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ names }),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll every 5 s until the backend finishes (long meetings can take a few minutes).
 * Network drops while waiting are ridden out (up to `maxOfflineMs`); only real errors stop it.
 */
export async function waitForJob(
  id: string,
  onTick?: (seconds: number) => void,
  { maxMs = 60 * 60_000, maxOfflineMs = 3 * 60_000 } = {}
): Promise<NoteJob> {
  const started = Date.now();
  let offlineSince: number | null = null;
  for (;;) {
    try {
      const job = await getJob(id);
      offlineSince = null;
      if (job.status !== "processing") return job;
    } catch (e) {
      if (!(e instanceof ApiError) || !e.retryable) throw e;
      offlineSince ??= Date.now();
      if (Date.now() - offlineSince > maxOfflineMs) throw e;
    }
    onTick?.(Math.round((Date.now() - started) / 1000));
    if (Date.now() - started > maxMs) throw new ApiError("Processing is taking too long. It will be checked again later.", 0, true);
    await sleep(5000);
  }
}
