import path from "node:path";

// 1 hour of 64 kbps mono ≈ 30 MB; uploaded videos are much bigger, hence 500 MB.
export const MAX_UPLOAD_MB = 500;

// Phones often send "application/octet-stream" for picked files: guess from the extension.
const MIME_BY_EXT: Record<string, string> = {
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".3gp": "video/3gpp",
};
// Spellings Gemini doesn't list, mapped to ones it does
const MIME_ALIASES: Record<string, string> = {
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/mp3": "audio/mpeg",
};

export function resolveMimeType(file: { mimetype?: string; originalname?: string }): string {
  let type = (file.mimetype || "").toLowerCase().split(";")[0].trim();
  if (!type || type === "application/octet-stream") {
    type = MIME_BY_EXT[path.extname(file.originalname || "").toLowerCase()] || type;
  }
  return MIME_ALIASES[type] || type;
}

export const isMedia = (type: string) => type.startsWith("audio/") || type.startsWith("video/");
