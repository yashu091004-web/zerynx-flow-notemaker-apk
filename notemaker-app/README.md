# Zernyx Note Maker (Android)

Expo (SDK 58) app for **in-person meetings**: Supabase login → one phone on the table records the room → saved on the phone → uploaded to `notemaker-service` → summary, action items with owners, decisions, transcript by speaker.

## How it works

- **Never loses a meeting.** Every recording (or picked file) is first copied to the app's own storage and listed under **Your meetings**. Upload retries by itself; with no connection it stays "Saved on phone" and uploads when the app is opened again or you tap **Upload now**. The local file is deleted only once the notes are ready. Each recording has a `clientId`, so a retried upload never creates a second meeting on the server.
- **Who is speaking?** In a room there are no captions, so the AI labels voices "Speaker 1, 2…" and names a voice only when the recording makes it clear (someone says their name, or is called by name and answers). Weaker guesses are pre-filled as *suggested* and are **not** used until you tap **Save names**. Saving updates the transcript, next steps and task owners together.
- **Tip for best results:** enter everyone's name in "Who is in the meeting?", and use names when talking ("Hardik, can you…").
- **Tasks go to Zernyx Flow, with your approval.** When the notes are ready they are saved as your private in-person note in Zernyx Flow (green "Saved in Zernyx Flow" on the result screen). Open it in Zernyx Flow → Notes → **Action items** and press **Create task** on each item you approve; only then does the owner get it. If saving failed, the result screen shows why and a **Save to Zernyx Flow** button.
- **Attendees:** your Zernyx Flow teammates are shown as chips under "Who is in the meeting?"; tap to add them.
- **Long meetings (1 hour and more)** work: the server listens in 20-minute parts and keeps the same speaker labels across parts. A 1-hour recording is about 29 MB. The app waits up to 60 minutes for the notes; after that the meeting stays under **Your meetings** and is checked again when the app is opened. Keep the phone charging for very long meetings (the screen stays on while recording).

## Run on your phone (development)

```powershell
npm install
copy .env.example .env     # fill EXPO_PUBLIC_API_URL, EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY
npx expo start
```

Scan the QR code with the **Expo Go** app. Phone and laptop must be on the same Wi-Fi.
For a local backend use your laptop's LAN IP (`ipconfig` → IPv4), e.g. `http://192.168.1.20:8080`, not `localhost`.

> Expo Go is for quick UI testing. Recording with the screen off only works in the real APK.

## Upload an existing recording

On the home screen, **Upload recording** lets you pick an audio or video file (m4a, mp3, wav, mp4, mov, webm…) instead of recording live.
The file name and size are shown first; tap **Upload & create notes** and it goes through the same flow as a live recording (title and attendees are sent too).
Max 500 MB. For a bigger video, extract the audio first: `ffmpeg -i video.mp4 -vn -ac 1 -b:a 64k audio.m4a`.
Uses `expo-document-picker` (install new native modules with `npx expo install`).

## Build the APK

First deploy `notemaker-service` on Railway (it needs an **https** URL; Android release builds block `http://`).

```powershell
npx eas-cli login                       # free Expo account
npx eas-cli init                        # first time only: links the project to your Expo account
# the app's settings (.env is NOT uploaded to the cloud build)
npx eas-cli env:create --environment preview --name EXPO_PUBLIC_API_URL --value https://<your-service>.up.railway.app --visibility plaintext
npx eas-cli env:create --environment preview --name EXPO_PUBLIC_SUPABASE_URL --value <Zernyx Flow Supabase URL> --visibility plaintext
npx eas-cli env:create --environment preview --name EXPO_PUBLIC_SUPABASE_ANON_KEY --value <anon key> --visibility plaintext
npx eas-cli build -p android --profile preview
```

The build runs in Expo's cloud (no Android Studio). At the end you get a download link for the `.apk`; share it for internal testing (enable "Install unknown apps" on the phone).
`EXPO_PUBLIC_*` values are public by design (baked into the app). **Never** add the Gemini key here; it lives only on the server.
If a setting is missing, the app opens to a message naming it instead of a blank screen.
The folder is not a git repo; if EAS asks, run `git init` first or set `EAS_NO_VCS=1`.

## Files

- `App.tsx` – all screens (login, home + "Your meetings", recording, processing, result + "Who is speaking?")
- `src/supabase.ts` – Supabase client, session saved on the phone
- `src/api.ts` – backend calls: upload, polling (rides out network drops), speaker names
- `src/outboxCore.ts` – the outbox: save → upload (retries) → wait → done, survives app restarts (no React Native imports, unit-tested)
- `src/outbox.ts` – connects the outbox to AsyncStorage and the phone's file storage (`expo-file-system`)
- `test/outbox.test.ts` – `npm test` (offline, double taps, app killed mid-upload, server lost the job, retries)
- `app.json` – mic permission + background recording (expo-audio plugin)
- `eas.json` – `preview` profile builds an APK using the EAS "preview" environment variables
- `eslint.config.js` – `npx expo lint`
