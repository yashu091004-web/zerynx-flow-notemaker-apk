// Which failures are worth retrying, and what to tell the user (never raw JSON from Gemini).

const statusOf = (e: unknown): number | undefined => {
  const s = (e as { status?: unknown })?.status;
  if (typeof s === "number") return s;
  // Some SDK errors only carry the HTTP code inside the JSON message
  const m = String((e as Error)?.message ?? "").match(/"code"\s*:\s*(\d{3})/);
  return m ? Number(m[1]) : undefined;
};

/** 429 / 5xx / network blips: worth retrying. Bad requests, bad files: not. */
export function isTransient(e: unknown): boolean {
  const status = statusOf(e);
  if (status !== undefined) return status === 429 || status === 408 || status >= 500;
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timed? ?out/i.test(String((e as Error)?.message));
}

/** A sentence a user can act on. */
export function friendlyError(e: unknown): string {
  const status = statusOf(e);
  const msg = String((e as Error)?.message ?? e ?? "");
  if (status === 429 || status === 503 || /high demand|overloaded|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(msg)) {
    return "The AI service is busy right now. Please try again in a few minutes.";
  }
  if (status !== undefined && status >= 500) return "The AI service had a problem. Please try again in a few minutes.";
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|network/i.test(msg)) {
    return "The server could not reach the AI service (network problem). Please try again.";
  }
  if (msg.startsWith("{")) return "The AI service rejected the recording. Please try again or upload a different file.";
  return msg || "Processing failed";
}
