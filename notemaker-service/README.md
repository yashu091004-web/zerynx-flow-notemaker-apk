# notemaker-service

Standalone Note Maker backend for **in-person meetings**. One phone on the table records the room → Gemini (same prompt + JSON schema as the online Notetaker, `src/lib/server/meeting-notes.ts`, plus in-room speaker rules) → transcript, summary, action items with the right owners.

## How speakers are identified (in-person)

Online, Meet captions say who spoke. In a room there is one mixed recording, so:
1. Gemini tells voices apart and labels them `Speaker 1`, `Speaker 2`… (same label for the same voice all meeting).
2. For each voice it says **how** it knows the name: `introduced` (said their own name), `answered` (was addressed by name and answered), `guess` (weaker hint, e.g. last name left on the attendee list) or `unknown`.
3. Only `introduced` / `answered` names are applied automatically (snapped to the attendee-list spelling). A `guess` is returned as `suggestion` and is **not** used until the user confirms it, so a task is never silently given to the wrong person.
4. The labelled result is stored as-is; names are swapped in when the notes are read. Correcting a name (`PATCH /notes/:id/speakers`) updates the transcript, next steps, decisions and action-item owners at once.

## Run locally (Windows PowerShell)

```powershell
npm install
copy .env.example .env      # then fill GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
npm run dev                 # http://localhost:8080/health -> {"ok":true}
```

## API

| Method | Path | Auth | What |
|---|---|---|---|
| GET | `/health` | no | Railway health check |
| GET | `/me` | yes | Who is logged in |
| POST | `/notes` | yes | multipart: `audio` (file), `attendees` (JSON array), `title`, `recordedAt` (ISO). Returns `{ jobId }` |
| GET | `/notes/:jobId` | yes | `{ status: processing | done | error, error?, result }`. `result.speakers`: `[{ label, name, suggestion, basis, evidence, confirmed }]` |
| GET | `/notes` | yes | Your recent notes (`?limit=20`) |
| PATCH | `/notes/:jobId/speakers` | yes | Body `{ "names": { "Speaker 2": "Hardik" } }` (empty name = unknown again). Returns the updated notes (and updates the Zernyx Flow note, if saved) |
| POST | `/notes/:jobId/flow` | yes | Save the finished notes in Zernyx Flow as your private in-person note. Safe to call again (same note id) |
| GET | `/flow/people` | yes | Your Zernyx Flow workspace members `{ organizationId, people: [{ uid, name }] }` (for the attendee chips) |

`POST /notes` also takes `tzOffset` (the phone's `getTimezoneOffset()`, used for due dates) and `clientId` (a unique id per recording). Uploading again with the same `clientId` returns the existing `jobId` instead of creating a second job, so the app can retry safely after a network drop.

Auth = `Authorization: Bearer <Supabase access token>` (same Supabase project as Zernyx Flow).

### Uploaded files (audio or video)

The `audio` field also takes uploaded files picked on the phone, including video: max **500 MB** (413 above that), and only `audio/*` or `video/*` (400 otherwise).
If the phone sends `application/octet-stream`, the type is guessed from the file extension (`.m4a .mp4 .mov .webm .mp3 .wav .aac .ogg .flac .3gp`); `audio/x-m4a` is sent to Gemini as `audio/mp4`.
Gemini only uses what is said; video frames are ignored. Video processing can take longer, so the wait limit is 20 minutes.

### Test without the app (PowerShell)

Get a token: log in once in the app, or call Supabase `auth/v1/token?grant_type=password`.

```powershell
$TOKEN = "<supabase access token>"
curl.exe -X POST http://localhost:8080/notes -H "Authorization: Bearer $TOKEN" `
  -F "audio=@C:\path\meeting.m4a" -F "attendees=[\"Kartik\",\"Hardik\"]"
# a video works the same way:  -F "audio=@C:\path\meeting.mp4;type=video/mp4"
curl.exe http://localhost:8080/notes/<jobId> -H "Authorization: Bearer $TOKEN"
```

## Tasks in Zernyx Flow (with approval)

Works exactly like the online Notetaker, and nobody gets a task until the recorder approves it:

1. When the notes are ready, the service saves them in Zernyx Flow as a **private in-person note** of the person who recorded (`tini_notes`, `mode IN_PERSON`, same id as the job, so saving twice never makes two notes). It writes **with that user's own login token**, so Zernyx Flow's database rules apply; no service key is used.
2. The recorder gets a "notes ready" notification. Nothing goes to admins, no task is created.
3. In Zernyx Flow → Notes → the meeting → **Action items**, the recorder checks each item (owner, due date, project, description) and presses **Create task**. That is Zernyx Flow's own button: the owner gets the task and a notification, exactly as for online meetings.
4. Speaker names fixed later in the app are copied to the Zernyx Flow note.

Requirements:
- `ZERNYX_FLOW_NOTES=on` on this service (default **off**: nothing is written to Zernyx Flow).
- Zernyx Flow must have Notes switched on (`NEXT_PUBLIC_NOTES_ENABLED=true`), otherwise users can't open the note to approve tasks.
- `SUPABASE_URL` / `SUPABASE_ANON_KEY` must be the **same Supabase project** as that Zernyx Flow.
- No change to Zernyx Flow's code or database is needed.

## Deploy on Railway (separate instance)

`railway.json` is included: build `npm run build`, start `npm start`, health check `/health`, restart on failure.

1. Push this folder to its own GitHub repo (`.env` is git-ignored and must stay out).
2. Railway → New Project → Deploy from GitHub repo.
3. **Add a Volume** (e.g. mounted at `/data`) so jobs and uploads survive redeploys.
4. Variables tab:

| Variable | Value | Needed |
|---|---|---|
| `GEMINI_API_KEY` | the key (from Kartik) | yes |
| `SUPABASE_URL` | Zernyx Flow's Supabase URL | yes |
| `SUPABASE_ANON_KEY` | Zernyx Flow's anon (public) key | yes |
| `DATA_DIR` | the Volume path, e.g. `/data` | yes |
| `ZERNYX_FLOW_NOTES` | `on` to save notes in Zernyx Flow | yes, for tasks |
| `GEMINI_MEETING_MODEL` | `gemini-3.5-flash` | optional (default) |
| `GEMINI_LISTEN_THINKING` | `MEDIUM` | optional (default) |
| `GEMINI_CHUNK_MINUTES` | `20` | optional (default) |
| `MAX_CONCURRENT_JOBS` | e.g. `3` | optional |
| `JOB_RETENTION_DAYS` | e.g. `14` | optional |

   Railway sets `PORT`. Don't set `NODE_ENV` to anything unusual.
5. Settings → Networking → Generate Domain. Check `https://<domain>/health` returns `{"ok":true}`.
6. Put that **https** URL in the app's `EXPO_PUBLIC_API_URL` (EAS variable) and build the APK. Android release builds block plain `http://`.

## Accuracy mode (default): two steps

`GEMINI_PIPELINE=two-pass` (default) or `single`.
1. **Listen** (audio, `GEMINI_LISTEN_THINKING`, default `MEDIUM`: as accurate as `HIGH` on both test meetings, in half the time): only an exact speaker-separated transcript, with rules for look-alike voices, people talking over each other and short interjections (`src/twopass.ts`).
2. **Notes** (text only, `GEMINI_THINKING_LEVEL`, default `LOW`): summary, tasks, decisions from that transcript, same field instructions as the online Note Maker.

Measured on a hard 47 s test meeting (5 people, two pairs of similar voices, 4 overlaps):

| | single call (LOW) | two-pass | two-pass + names round at the start |
|---|---|---|---|
| Voices kept apart | 92% | 97% | **100%** |
| Lines with the right name | 74% | 90% | **93%** (only an overlapped "yeah" missed) |
| Task owners right | 81% | 95% | **96–100%** |
| Tokens per minute of meeting | ~5,300 | ~11,800 | ~10,000 |

Tried and dropped: more thinking in one call (2.4x tokens, no gain in telling voices apart), a second "listen again and correct" pass (+40% tokens, no gain), fewer video frames (lost the last seconds of speech).

## Long meetings (1 hour and more)

One listen call cannot write a whole 1-hour transcript (Gemini's answer is capped at 65,536 tokens, thinking included). So (`src/long.ts`):
1. The length is read from Gemini's free token count (audio = 32 tokens per second).
2. Up to 25 minutes: one listen call, as above. Longer: the recording is **uploaded once and cached**, and the listen step runs per 20-minute part ("write only 20:00–40:00"). Every part still hears the whole recording, and gets the voices found so far with a few of their lines and times, so it uses the **same labels** for the same people (names said in minute 1 still count in minute 55).
3. The parts are joined (a line repeated at a boundary is kept once), speakers are merged (a sure name is never replaced by a later guess), and the notes are written from the full transcript as text.
4. Safety nets: if a part's answer still does not fit, that part is split in half (down to 5 minutes); if a meeting just under 25 minutes does not fit, it is redone in two parts; if caching fails, the recording is sent with each part (works, costs more).

`GEMINI_CHUNK_MINUTES` (default 20) sets the part length. Times stay `mm:ss` from the start (past an hour: `75:30`). Limit: 9 hours (Gemini), 500 MB upload (a 1-hour phone recording at 64 kbps is about 29 MB).

Measured (synthetic meetings, 5 people, names said only in the first minute):

| | 6 min in 3 parts (test setting) | 62 min in 3 parts (default) |
|---|---|---|
| Same label kept for each person across parts | 5/5 | 5/5 |
| Lines with the right name | 51/54 | 519/544 (95%) |
| Task owners right | 11/11 | 11/11 |
| Processing time | 1.5 min | 7.4 min |
| Tokens | 47k (36k of them cached) | 369k (356k of them cached, billed at the lower cache price) |

## Token use (cost)

- `GEMINI_PIPELINE=single` halves the tokens (see the table above) for easy rooms.
- `GEMINI_THINKING_LEVEL` (default `LOW`; `DEFAULT` = model default) is used for the notes step (and the single call).
- **MP4 / MOV / 3GP videos: only the sound is uploaded.** `src/mp4audio.ts` copies the AAC audio out of the video (normal and fragmented MP4, no ffmpeg) into a small `.aac` file. Measured on a 3-minute, 21 MB test video: 3 MB uploaded, total time 100 s → 37–41 s, same accuracy. If the file can't be read that way (or Gemini rejects it), it falls back to:
- Other videos are sent as their audio track (`video/mp4` → `audio/mp4`, `video/webm` → `audio/webm`); if Gemini rejects that, the real video is sent at low resolution. Do not lower the video frame rate: at 0.1–0.5 fps Gemini dropped the last seconds of speech.
- Audio input costs a fixed ~32 tokens per second regardless of bitrate, so the phone's recording quality does not change the cost.
- Every call logs `[gemini] tokens: input=… output=… thinking=… total=…`.

## Reliability

- **Jobs are saved to disk** (`DATA_DIR`, default `./data`): one JSON file per job, written atomically. After a restart or crash, unfinished jobs continue automatically (the recording is kept until the notes are done). Finished jobs are kept `JOB_RETENTION_DAYS` (default 30).
- **Gemini busy / network errors** are retried: 5 tries over ~75 s, then the whole job again after 1 min and 5 min, keeping the recording. Users get a plain message, never raw JSON.
- **Queue**: at most `MAX_CONCURRENT_JOBS` (default 2) meetings go to Gemini at once.
- Optional variables: `DATA_DIR`, `MAX_CONCURRENT_JOBS`, `JOB_RETENTION_DAYS`.
- On Railway, **add a Volume** and set `DATA_DIR` to its mount path (e.g. `/data`); without it the disk is wiped on every redeploy.

## Tests

```powershell
npm test         # unit tests: speakers, names, dates, mime types, store, queue, retries, crash-resume
npx tsc --noEmit
```

## Known limits / TODO

- One server instance (jobs on its own disk). To run several instances, move `FileJobStore` (`src/store.ts`) to Supabase; the routes stay the same.
- A long meeting holds one of the `MAX_CONCURRENT_JOBS` slots for its whole processing time (about 7–8 minutes per hour of meeting); raise it if many long meetings arrive at once.
- Voices that sound very alike can occasionally be merged into one label; the user fixes it in the "Who is speaking?" step.
- Overlapping speech: when two people talk at once, about half of those overlapped lines get the wrong speaker. Owners of tasks were right in every test, because tasks are usually said clearly; the recorder checks each one before **Create task** anyway.
- Secrets: `.env` is git-ignored. The Gemini key must never go into the app.
