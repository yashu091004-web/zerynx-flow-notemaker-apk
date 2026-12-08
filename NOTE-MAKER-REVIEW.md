# Note Maker for in-person meetings: review, test results, deployment

Status as of 7 Dec 2026. Two folders: `notemaker-service` (Node/Express on Railway, Gemini) and `notemaker-app` (Expo Android app).
No Zernyx Flow code or database change is needed.

## 1. Today's in-person notes in Zernyx Flow, and its limits

Notes → "This room — microphone" (`src/lib/lily/note-taker/tini-note-taker-context.tsx`, `capture.ts`):
the browser records the room and sends an **8-second chunk** at a time to Gemini (or Deepgram) for transcription, then Gemini writes the summary and action items at the end.

Limits seen:
- **Speakers don't carry across chunks.** Each 8-second piece is labelled on its own, so "Speaker 1" in one chunk is not the same person in the next. With 5 people the owners of tasks are unreliable.
- **Overlaps and chunk edges** cut words and sentences.
- **Browser tab must stay open** for the whole meeting; a laptop has to be in the room. No phone app.
- **Long meetings** are many small calls with no shared context.
- Notes UI is behind `NEXT_PUBLIC_NOTES_ENABLED`.

## 2. The online Notetaker (what we copied)

`src/lib/server/notetaker-process.ts` + `src/lib/server/meeting-notes.ts`: after a meeting the whole recording is processed at once, a `tini_notes` row is written with transcript, summary (`meeting_report`) and `action_items`, and the person reviews items in the note's **Action items** tab, where **Create task** makes the real task (owner matched with `note-action-people.ts`).

## 3. What we built

- **Android app:** login with the Zernyx Flow account, record (or upload audio/video), saved on the phone first so nothing is lost, uploads with retries.
- **Service:** the whole recording goes to Gemini in two passes (1: who said what, 2: notes and tasks). Speakers keep one label for the whole meeting; a name is used only when the recording makes it clear, and the user confirms the rest in "Who is speaking?". Meetings over 25 minutes are processed in 20-minute parts that share the same speaker labels. Video files: the sound is taken out first, which makes them about 2.5× faster.
- **Zernyx Flow, same as online:** finished notes are saved as the recorder's **private in-person note**, using that user's own login. Zernyx Flow's database rules apply, and no service key is used. The recorder gets a "notes ready" alert. **Nobody gets a task until the recorder presses Create task** in Zernyx Flow; this is Zernyx Flow's own button, so the owner, notification and description work exactly like online. Due dates ("Wednesday") are turned into dates on the recorder's time zone at 9:00, like Zernyx Flow.
- **Security:** the Gemini key lives only on the server (environment variable). The app holds only public values (service URL, Supabase URL, anon key). `.env` is git-ignored.

## 4. Test results

| Test | Result |
|---|---|
| 3-min video, 5 people, 10 overlaps | names 5/5, task owners 8–9 of 9, 37–41 s (was 100 s) |
| 6-min meeting (3 parts) | 51/54 lines right speaker, owners 11/11 |
| 62-min meeting (3 × 20 min) | labels consistent across parts, 95% lines (519/544), owners 11/11, 7.4 min, 369k tokens (356k cached) |
| Zernyx Flow, local copy | 23/23 checks: note saved once even when saved twice at once, private to the recorder (teammate can't read it), no task before approval, Create task gives the owner the task + notification, renaming speakers updates the note |
| Automated | service 31/31 tests, both `tsc --noEmit` clean, app lint clean |

Known weak spot: when two people talk at the same time, about **half of the overlapped lines** get the wrong speaker. Task owners were right in the tests, and the recorder checks each item before Create task.

Bugs found and fixed while testing: "Monday" said on a Monday became today (now next Monday); a fragmented MP4 from Chrome had no sound extracted; renaming a speaker and back could swap two people's lines in the summary (rebuilt from labels now, with a test).

## 5. Deployment

**Railway (new, separate service):** deploy `notemaker-service` (`railway.json` included), add a Volume, and set the variables listed in `notemaker-service/README.md`. Required: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` (same Supabase as Zernyx Flow), `DATA_DIR`, `ZERNYX_FLOW_NOTES=on`.

**Zernyx Flow production:** `NEXT_PUBLIC_NOTES_ENABLED=true`, otherwise people can't open the note to approve tasks. This is a setting, not a code change.

**APK:** needs an Expo account. Set the three `EXPO_PUBLIC_*` values in EAS (`preview` environment), with the Railway **https** URL. Then run `npx eas-cli build -p android --profile preview`. Steps are in `notemaker-app/README.md`.

**Before using it on the real database:** do one test meeting with a test account and check the note and one Create task in Zernyx Flow. Locally everything was tested on a copy of the database; nothing has been written to production.
