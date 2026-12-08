import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  RecordingPresets,
  requestNotificationPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from "expo-audio";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import type { Session } from "@supabase/supabase-js";

import { missingConfig, supabase } from "./src/supabase";
import * as DocumentPicker from "expo-document-picker";
import { getFlowPeople, getJob, renameSpeakers, sendToFlow, type ActionItem, type FlowPerson, type NoteJob } from "./src/api";
import { outbox, saveMeeting, type OutboxEntry } from "./src/outbox";

// Mono, 64 kbps AAC (.m4a): clear enough for speech, ~30 MB per hour.
const RECORDING = { ...RecordingPresets.HIGH_QUALITY, numberOfChannels: 1, bitRate: 64000 };
// Same limit as the backend (multer fileSize)
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// Zernyx Flow's dark theme (src/app/styles/tokens.css), so Note Maker looks like part of it.
const C = {
  page: "#0A1010",
  panel: "#0F1717",
  card: "#131D1D",
  cardHover: "#182424",
  input: "#0D1515",
  border: "rgba(255,255,255,0.08)",
  borderStrong: "rgba(255,255,255,0.16)",
  borderActive: "rgba(63,217,208,0.5)",
  text: "#EDF4F4",
  text2: "rgba(237,244,244,0.58)",
  text3: "rgba(237,244,244,0.38)",
  teal: "#3FD9D0",
  tealBright: "#74F1E9",
  tealTint: "rgba(63,217,208,0.12)",
  tealTint18: "rgba(63,217,208,0.18)",
  primary: "#19B8B8",
  primaryText: "#04211F",
  danger: "#F2685F",
  dangerTint: "rgba(242,104,95,0.12)",
  warn: "#E0A34A",
  warnTint: "rgba(224,163,74,0.14)",
};

// React Native's Alert does nothing in the browser, so errors would vanish silently there
function showAlert(title: string, message: string) {
  if (Platform.OS === "web") window.alert(`${title}\n\n${message}`);
  else Alert.alert(title, message);
}

type Screen = "home" | "recording" | "processing" | "result";
type Tab = "summary" | "transcript" | "actions";

export default function App() {
  return (
    <SafeAreaView style={s.safe}>
      <StatusBar style="light" />
      {missingConfig.length ? (
        <Center>
          <Text style={s.errorTitle}>This build is not set up</Text>
          <Text style={s.error}>{missingConfig.join(", ")} missing.</Text>
          <Text style={[s.muted, { marginTop: 8, textAlign: "center" }]}>Set them in EAS (or .env for local runs) and build again.</Text>
        </Center>
      ) : (
        <Main />
      )}
    </SafeAreaView>
  );
}

function Main() {
  const [session, setSession] = useState<Session | null>(null);
  const [booting, setBooting] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setBooting(false);
    });
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (booting) return <Center><ActivityIndicator color={C.teal} /></Center>;
  return session ? <NoteMaker email={session.user.email ?? ""} /> : <Login />;
}

// ---------------- Login ----------------
function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function signIn() {
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error) showAlert("Login failed", error.message);
  }

  return (
    <ScrollView contentContainerStyle={s.loginPage} keyboardShouldPersistTaps="handled">
      <View style={s.loginCard}>
        <Image source={require("./assets/zernyx-logo.png")} style={s.loginLogo} />
        <Text style={s.h1}>Note Maker</Text>
        <Text style={[s.muted, { marginBottom: 12 }]}>Sign in with your Zernyx Flow account</Text>
        <Text style={s.label}>Email</Text>
        <Input placeholder="you@company.com" autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} />
        <Text style={s.label}>Password</Text>
        <Input placeholder="••••••••" secureTextEntry value={password} onChangeText={setPassword} onSubmitEditing={signIn} />
        <Button label={busy ? "Signing in…" : "Sign in"} onPress={signIn} disabled={busy || !email || !password} />
      </View>
    </ScrollView>
  );
}

// ---------------- Record → Save on phone → Upload → Result ----------------
function NoteMaker({ email }: { email: string }) {
  const recorder = useAudioRecorder(RECORDING);
  const recState = useAudioRecorderState(recorder, 500);

  const [screen, setScreen] = useState<Screen>("home");
  const [tab, setTab] = useState<Tab>("summary");
  const [title, setTitle] = useState("");
  const [attendeeText, setAttendeeText] = useState("");
  const [waited, setWaited] = useState(0);
  const [job, setJob] = useState<NoteJob | null>(null);
  const [picked, setPicked] = useState<DocumentPicker.DocumentPickerAsset | null>(null);
  const [entries, setEntries] = useState<OutboxEntry[]>([]);
  const [people, setPeople] = useState<FlowPerson[]>([]);
  const busy = useRef(false);

  const attendees = [...new Set(attendeeText.split(",").map((a) => a.trim()).filter(Boolean))];
  // Tap a teammate to add or remove them (their Zernyx Flow name, so tasks match the right person)
  function toggleAttendee(name: string) {
    const has = attendees.some((a) => a.toLowerCase() === name.toLowerCase());
    setAttendeeText((has ? attendees.filter((a) => a.toLowerCase() !== name.toLowerCase()) : [...attendees, name]).join(", "));
  }

  // The people in the user's Zernyx Flow workspace (best effort: typing names still works)
  useEffect(() => {
    getFlowPeople().then((r) => setPeople(r.people)).catch(() => {});
  }, []);

  // Meetings saved on the phone: load them, and keep uploading whenever the app is in front.
  useEffect(() => {
    const unsub = outbox.subscribe(setEntries);
    outbox.init().then(() => {
      setEntries(outbox.list());
      outbox.resumeAll();
    });
    const sub = AppState.addEventListener("change", (st) => { if (st === "active") outbox.resumeAll(); });
    return () => { unsub(); sub.remove(); };
  }, []);

  async function start() {
    try {
      const mic = await requestRecordingPermissionsAsync();
      if (!mic.granted) return showAlert("Microphone needed", "Allow microphone access to record meetings.");
      // Phone only: shows "Recording…" while in background (this function doesn't exist in the browser)
      if (Platform.OS !== "web" && typeof requestNotificationPermissionsAsync === "function") {
        await requestNotificationPermissionsAsync().catch(() => {});
      }

      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, allowsBackgroundRecording: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      await activateKeepAwakeAsync().catch(() => {}); // keep-awake is best effort (not all browsers allow it)
      setScreen("recording");
    } catch (e) {
      setScreen("home");
      showAlert("Could not start recording", (e as Error).message);
    }
  }

  async function stop() {
    try {
      await recorder.stop();
    } catch (e) {
      setScreen("home");
      return showAlert("Recording failed", (e as Error).message);
    } finally {
      deactivateKeepAwake();
    }
    const uri = recorder.uri;
    if (!uri) {
      setScreen("home");
      return showAlert("Recording failed", "No audio file was saved.");
    }
    // Phones record AAC (.m4a); browsers record WebM
    const file = Platform.OS === "web"
      ? { name: "meeting.webm", mimeType: "audio/webm" }
      : { name: "meeting.m4a", mimeType: "audio/mp4" };
    await saveAndProcess({ uri, ...file });
  }

  // Pick an existing audio/video file instead of recording live
  async function pickFile() {
    const res = await DocumentPicker.getDocumentAsync({ type: ["audio/*", "video/*"], copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.length) return;
    const a = res.assets[0];
    if (a.size && a.size > MAX_UPLOAD_BYTES) {
      return showAlert("File too large", "File too large. Extract the audio first (ffmpeg -i video.mp4 -vn -ac 1 -b:a 64k audio.m4a)");
    }
    setPicked(a);
  }

  // Live recordings and picked files: save on the phone first, then upload → poll → result
  async function saveAndProcess(file: { uri: string; name?: string; mimeType?: string; sizeBytes?: number }) {
    let entry: OutboxEntry;
    try {
      entry = await saveMeeting({ ...file, title: title.trim(), attendees });
    } catch (e) {
      setScreen("home");
      return showAlert("Could not save the recording", (e as Error).message);
    }
    setPicked(null);
    setTitle("");
    await follow(() => outbox.process(entry.clientId, setWaited));
  }

  // Shows the processing screen while the outbox works, then the result or what went wrong.
  async function follow(work: () => Promise<OutboxEntry>) {
    if (busy.current) return;
    busy.current = true;
    setScreen("processing");
    setWaited(0);
    try {
      const e = await work();
      if (e.state === "done" && e.jobId) return await openNotes(e.jobId);
      setScreen("home");
      if (e.state === "error") showAlert("Notes could not be created", e.error || "Processing failed");
      else showAlert("Saved on this phone", "No connection right now. It will upload by itself when the phone is back online.");
    } catch (e) {
      setScreen("home");
      showAlert("Something went wrong", (e as Error).message);
    } finally {
      busy.current = false;
    }
  }

  async function openNotes(jobId: string) {
    try {
      const j = await getJob(jobId);
      if (j.status !== "done" || !j.result) throw new Error(j.error || "Notes are not ready yet");
      setJob(j);
      setTab("summary");
      setScreen("result");
      // Not in Zernyx Flow yet (e.g. it was offline when the notes finished): try again quietly
      if (!(j.result.flow && "noteId" in j.result.flow)) {
        sendToFlow(jobId).then((u) => setJob((cur) => (cur?.id === jobId ? u : cur))).catch(() => {});
      }
    } catch (e) {
      setScreen("home");
      showAlert("Could not open the notes", (e as Error).message);
    }
  }

  if (screen === "recording") {
    return (
      <Center>
        <View style={s.recBadge}>
          <View style={s.recDot} />
          <Text style={s.recText}>Recording · In person</Text>
        </View>
        <Text style={s.timer}>{fmt(recState.durationMillis)}</Text>
        <Text style={s.muted}>Keep the phone in the middle of the table</Text>
        <View style={[s.card, { marginTop: 20, maxWidth: 420 }]}>
          <Text style={s.cardLabel}>TIP</Text>
          <Text style={s.body2}>Start with a quick names round (everyone says “I’m …”) so each voice is matched to the right person.</Text>
        </View>
        <View style={{ height: 24, alignSelf: "stretch" }} />
        <View style={{ alignSelf: "stretch", maxWidth: 420, width: "100%", marginHorizontal: "auto" }}>
          <Button label="Stop & create notes" onPress={stop} danger />
        </View>
      </Center>
    );
  }

  if (screen === "processing") {
    return (
      <Center>
        <ActivityIndicator size="large" color={C.teal} />
        <Text style={[s.h2, { marginTop: 18 }]}>Creating notes…</Text>
        <Text style={s.muted}>{waited}s · long meetings can take a few minutes</Text>
        <Text style={[s.muted, { marginTop: 10, textAlign: "center", maxWidth: 360 }]}>The recording is saved on this phone, so nothing is lost if the connection drops.</Text>
      </Center>
    );
  }

  if (screen === "result" && job?.result) {
    const r = job.result;
    const close = () => { setJob(null); setScreen("home"); };
    return (
      <View style={{ flex: 1 }}>
        <TopBar email={email} onBack={close} />
        <ScrollView contentContainerStyle={s.page} keyboardShouldPersistTaps="handled">
          <Text style={s.h1}>{r.title}</Text>
          <View style={s.metaRow}>
            <Text style={s.meta}>{r.meeting.transcript.length ? `◷ ${r.meeting.transcript[r.meeting.transcript.length - 1].t}` : ""}</Text>
            {r.speakers.length > 0 && (
              <View style={s.metaRow}>
                <AvatarStack names={r.speakers.map((sp) => sp.name || sp.label)} />
                <Text style={s.meta}>{r.speakers.length} {r.speakers.length === 1 ? "person" : "people"}</Text>
              </View>
            )}
          </View>

          <View style={s.tabs}>
            <TabButton label="Summary" on={tab === "summary"} onPress={() => setTab("summary")} />
            <TabButton label="Transcript" count={r.meeting.transcript.length} on={tab === "transcript"} onPress={() => setTab("transcript")} />
            <TabButton label="Action items" count={r.actionItems.length} on={tab === "actions"} onPress={() => setTab("actions")} />
          </View>

          {tab === "summary" && (
            <>
              <Text style={s.body}>{r.summary}</Text>
              <FlowStatus job={job} onSaved={setJob} />
              <SpeakerNames key={job.id} job={job} onSaved={setJob} />

              <Section title="Key takeaways">
                {r.meeting.takeaways.length === 0 && <Text style={s.muted}>None</Text>}
                {r.meeting.takeaways.map((t, i) => (
                  <View key={i} style={s.bullet}>
                    <View style={s.bulletDot} />
                    <Text style={[s.body2, { flex: 1 }]}><Text style={s.bold}>{t.title}</Text>{t.title ? " · " : ""}{t.text}</Text>
                  </View>
                ))}
              </Section>

              <Section title="Next steps">
                {r.meeting.next_steps.length === 0 && <Text style={s.muted}>None</Text>}
                {r.meeting.next_steps.map((n, i) => (
                  <View key={i} style={[s.card, s.rowCard]}>
                    <Avatar name={n.who || "?"} />
                    <View style={{ flex: 1 }}>
                      <Text style={s.bold}>{n.who || "Unassigned"}</Text>
                      {n.items.map((it, k) => <Text key={k} style={s.body2}>{it}</Text>)}
                    </View>
                  </View>
                ))}
              </Section>

              <Section title="Decisions">
                {r.meeting.decisions.length === 0 && <Text style={s.muted}>None</Text>}
                {r.meeting.decisions.map((d, i) => (
                  <View key={i} style={s.bullet}>
                    <Text style={s.time}>{d.t}</Text>
                    <Text style={[s.body2, { flex: 1 }]}>{d.text}</Text>
                  </View>
                ))}
              </Section>
            </>
          )}

          {tab === "transcript" && (
            <View style={{ marginTop: 4 }}>
              {r.meeting.transcript.map((t, i) => (
                <View key={i} style={s.line}>
                  <Avatar name={t.speaker} size={22} />
                  <View style={{ flex: 1 }}>
                    <View style={s.metaRow}>
                      <Text style={s.lineName}>{t.speaker}</Text>
                      <Text style={s.time}>{t.t}</Text>
                    </View>
                    <Text style={s.body2}>{t.text}</Text>
                  </View>
                </View>
              ))}
            </View>
          )}

          {tab === "actions" && (
            <View style={{ marginTop: 4 }}>
              <Text style={s.extracted}>✦ EXTRACTED FROM THE NOTE</Text>
              {r.actionItems.length === 0 && <Text style={s.muted}>No action items found.</Text>}
              {r.actionItems.map((a) => <ActionCard key={a.id} a={a} />)}
              <Text style={[s.muted, { marginTop: 8 }]}>Approve each one in Zernyx Flow → Notes → Action items → Create task.</Text>
            </View>
          )}

          <View style={{ height: 8 }} />
          <Button label="Back to meetings" onPress={close} secondary />
        </ScrollView>
      </View>
    );
  }

  // home
  return (
    <View style={{ flex: 1 }}>
      <TopBar email={email} />
      <ScrollView contentContainerStyle={s.page} keyboardShouldPersistTaps="handled">
        <Text style={s.h1}>New meeting</Text>
        <Text style={[s.muted, { marginBottom: 8 }]}>One phone on the table records the room. Notes and tasks go to Zernyx Flow.</Text>

        <View style={s.card}>
          <Text style={s.label}>Meeting title <Text style={s.optional}>(optional)</Text></Text>
          <Input placeholder="e.g. Sprint sync" value={title} onChangeText={setTitle} />

          <Text style={[s.label, { marginTop: 14 }]}>Who is in the meeting?</Text>
          <Input placeholder="Kartik, Hardik, Yashika" value={attendeeText} onChangeText={setAttendeeText} />
          {people.length > 0 && (
            <View style={s.chips}>
              {people.map((p) => {
                const on = attendees.some((a) => a.toLowerCase() === p.name.toLowerCase());
                return (
                  <Pressable key={p.uid} onPress={() => toggleAttendee(p.name)} style={[s.chip, on && s.chipOn]}>
                    <Avatar name={p.name} size={18} />
                    <Text style={[s.chipText, on && s.chipTextOn]}>{p.name}</Text>
                    {on && <Text style={s.chipTextOn}>✓</Text>}
                  </Pressable>
                );
              })}
            </View>
          )}
          <Text style={[s.muted, { marginTop: 10 }]}>Names help match each voice and give tasks to the right person. Best: everyone says their name once at the start, and use names when talking (“Yashika, can you…”).</Text>
        </View>

        <Button label="●  Start recording" onPress={start} />
        <Button label="Upload recording" onPress={pickFile} secondary />

        {picked && (
          <View style={[s.card, { marginTop: 12 }]}>
            <Text style={s.cardLabel}>SELECTED FILE</Text>
            <Text style={s.bold} numberOfLines={2}>{picked.name}</Text>
            <Text style={s.muted}>{picked.size ? fmtSize(picked.size) : "Size unknown"}</Text>
            <Button label="Upload & create notes"
              onPress={() => saveAndProcess({ uri: picked.uri, name: picked.name, mimeType: picked.mimeType, sizeBytes: picked.size })} />
            <Pressable onPress={() => setPicked(null)} style={{ alignItems: "center", marginTop: 12 }}>
              <Text style={s.link}>Cancel</Text>
            </Pressable>
          </View>
        )}

        {entries.length > 0 && (
          <Section title="Your meetings" count={entries.length}>
            {entries.map((e) => (
              <MeetingRow key={e.clientId} entry={e}
                onOpen={() => e.jobId && follow(async () => e).then(() => {})}
                onRetry={() => follow(() => outbox.retry(e.clientId))}
                onRemove={() => outbox.remove(e.clientId).catch((err) => showAlert("Can't remove yet", (err as Error).message))} />
            ))}
          </Section>
        )}
      </ScrollView>
    </View>
  );
}

// Top bar: Zernyx logo + product name, like Zernyx Flow's sidebar header
function TopBar({ email, onBack }: { email: string; onBack?: () => void }) {
  return (
    <View style={s.topBar}>
      {onBack ? (
        <Pressable onPress={onBack} style={s.backBtn}><Text style={s.backText}>‹  Meetings</Text></Pressable>
      ) : (
        <View style={s.brand}>
          <Image source={require("./assets/zernyx-logo.png")} style={s.logo} />
          <View>
            <Text style={s.brandSmall}>ZERNYX FLOW</Text>
            <Text style={s.brandName}>Note Maker</Text>
          </View>
        </View>
      )}
      <View style={s.brand}>
        <Pressable onPress={() => supabase.auth.signOut()}><Text style={s.topLink}>Log out</Text></Pressable>
        <Avatar name={email.split("@")[0].replace(/[._-]+/g, " ")} size={30} />
      </View>
    </View>
  );
}

const STATE_LABEL: Record<OutboxEntry["state"], string> = {
  saved: "Saved on phone",
  uploading: "Uploading…",
  processing: "Creating notes…",
  done: "Notes ready",
  error: "Failed",
};

function MeetingRow({ entry: e, onOpen, onRetry, onRemove }: { entry: OutboxEntry; onOpen: () => void; onRetry: () => void; onRemove: () => void }) {
  const when = new Date(e.recordedAt).toLocaleString();
  const tone = e.state === "done" ? "good" : e.state === "error" ? "bad" : "warn";
  return (
    <Pressable onPress={e.state === "done" ? onOpen : undefined} style={s.card}>
      <View style={[s.metaRow, { justifyContent: "space-between" }]}>
        <Text style={[s.bold, { flex: 1 }]} numberOfLines={1}>🎙  {e.title || (e.name !== "meeting.m4a" ? e.name : "Meeting")}</Text>
        <Pill label={STATE_LABEL[e.state]} tone={tone} />
      </View>
      <Text style={[s.meta, { marginTop: 4 }]}>{when}{e.sizeBytes ? `  ·  ${fmtSize(e.sizeBytes)}` : ""}</Text>
      {!!e.error && <Text style={[s.error, { marginTop: 4 }]}>{e.error}</Text>}
      <View style={[s.metaRow, { gap: 18, marginTop: 10 }]}>
        {e.state === "done" && <Pressable onPress={onOpen}><Text style={s.link}>Open notes</Text></Pressable>}
        {(e.state === "saved" || e.state === "error") && <Pressable onPress={onRetry}><Text style={s.link}>{e.state === "error" ? "Try again" : "Upload now"}</Text></Pressable>}
        {e.state !== "uploading" && e.state !== "processing" && (
          <Pressable onPress={onRemove}><Text style={[s.link, { color: C.danger }]}>Remove</Text></Pressable>
        )}
      </View>
    </Pressable>
  );
}

// One action item, drawn like Zernyx Flow's Action items tab
function ActionCard({ a }: { a: ActionItem }) {
  return (
    <View style={[s.card, s.rowCard]}>
      <Avatar name={a.who || "?"} size={28} />
      <View style={{ flex: 1 }}>
        <Text style={s.bold}>{a.text}</Text>
        {!!a.description && <Text style={[s.body2, { marginTop: 2 }]}>{a.description}</Text>}
        <View style={[s.metaRow, { marginTop: 6, flexWrap: "wrap" }]}>
          <Text style={s.metaStrong}>{a.who || "Unassigned"}</Text>
          {!!(a.dueDate || a.due) && <><Text style={s.sep}>|</Text><Text style={s.meta}>◷ {fmtDue(a.dueDate, a.due)}</Text></>}
          {!!a.project && <><Text style={s.sep}>|</Text><Text style={s.meta}>▦ {a.project}</Text></>}
          {a.kind === "DELIVERABLE" && <Pill label="Weekly deliverable" tone="warn" />}
        </View>
      </View>
    </View>
  );
}

// In a room nobody's name is on screen: voices are "Speaker 1, 2…". Gemini names a voice only when
// the recording makes it clear; here the user confirms or fixes them, and every section updates.
function SpeakerNames({ job, onSaved }: { job: NoteJob; onSaved: (j: NoteJob) => void }) {
  const speakers = job.result?.speakers ?? [];
  // Guesses are pre-filled so one tap on Save confirms them; they are not used until then
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(speakers.map((sp) => [sp.label, sp.name || sp.suggestion || ""])));
  const [saving, setSaving] = useState(false);
  if (!speakers.length) return null;

  const changed = speakers.some((sp) => (names[sp.label] ?? "").trim() !== sp.name);
  const unknown = speakers.filter((sp) => !sp.name && !sp.suggestion).length;
  const guessed = speakers.filter((sp) => !sp.name && sp.suggestion).length;

  async function save() {
    setSaving(true);
    try {
      const updated = await renameSpeakers(job.id, Object.fromEntries(speakers.map((sp) => [sp.label, (names[sp.label] ?? "").trim()])));
      onSaved(updated);
      if (updated.flowWarning) showAlert("Zernyx Flow not updated yet", updated.flowWarning);
    } catch (e) {
      showAlert("Could not save names", (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section title="Who is speaking?">
      <Text style={[s.muted, { marginBottom: 4 }]}>
        {unknown ? `${unknown} voice(s) could not be named from the recording. ` : ""}
        {guessed ? `${guessed} name(s) are only suggestions and are not used until you save. ` : ""}
        Check the names; tasks and the transcript update when you save.
      </Text>
      <View style={s.card}>
        {speakers.map((sp, i) => (
          <View key={sp.label} style={i ? { marginTop: 12 } : undefined}>
            <View style={s.metaRow}>
              <Text style={s.labelInline}>{sp.label}</Text>
              {sp.confirmed ? <Pill label="Confirmed" tone="good" /> : sp.suggestion ? <Pill label="Suggested · please confirm" tone="warn" /> : <Pill label="Unknown" tone="muted" />}
            </View>
            {!!sp.evidence && <Text style={[s.meta, { marginTop: 4, fontStyle: "italic" }]}>“{sp.evidence}”</Text>}
            <Input placeholder="Name" value={names[sp.label] ?? ""}
              onChangeText={(v) => setNames((n) => ({ ...n, [sp.label]: v }))} />
          </View>
        ))}
        <Button label={saving ? "Saving…" : "Save names"} onPress={save} disabled={saving || !changed} />
      </View>
    </Section>
  );
}

// Where the tasks go next: the note in Zernyx Flow. The person who recorded the meeting opens it,
// checks each task (owner, due date, description) and presses Create task. Nothing is assigned before.
function FlowStatus({ job, onSaved }: { job: NoteJob; onSaved: (j: NoteJob) => void }) {
  const flow = job.result?.flow;
  const [saving, setSaving] = useState(false);
  async function save() {
    setSaving(true);
    try {
      onSaved(await sendToFlow(job.id));
    } catch (e) {
      showAlert("Not saved to Zernyx Flow", (e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  if (flow && "noteId" in flow) {
    return (
      <View style={[s.card, s.flowOk]}>
        <Text style={[s.bold, { color: C.tealBright }]}>✓  Saved in Zernyx Flow</Text>
        <Text style={[s.body2, { marginTop: 4 }]}>Open Notes in Zernyx Flow, check each task (who, due date, description) and press Create task. Nobody gets a task before you do.</Text>
        <Text style={[s.meta, { marginTop: 4 }]}>Names you correct below are updated there too.</Text>
      </View>
    );
  }
  return (
    <View style={[s.card, s.flowWarn]}>
      <Text style={[s.bold, { color: C.warn }]}>Not in Zernyx Flow yet</Text>
      {flow && "error" in flow && <Text style={[s.error, { marginTop: 4 }]}>{flow.error}</Text>}
      <Button label={saving ? "Saving…" : "Save to Zernyx Flow"} onPress={save} disabled={saving} />
    </View>
  );
}

// ---------------- small UI helpers ----------------
function fmt(ms: number) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function fmtSize(bytes: number) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
// "2026-12-09" → "Wed, 9 Dec"; anything else is shown as said ("next sprint")
function fmtDue(dueDate: string | null, due: string) {
  const m = dueDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return due || dueDate || "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
// Same colour per name as Zernyx Flow's avatars (hue from the letters of the name)
function avatarColors(name: string) {
  const hue = Math.abs(name.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0) % 360);
  return { bg: `hsl(${hue}, 22%, 66%)`, fg: `hsl(${hue}, 45%, 20%)` };
}
function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
}
function Avatar({ name, size = 24 }: { name: string; size?: number }) {
  const c = avatarColors(name);
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.bg, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: c.fg, fontSize: size * 0.4, fontWeight: "700" }}>{initials(name)}</Text>
    </View>
  );
}
function AvatarStack({ names }: { names: string[] }) {
  return (
    <View style={{ flexDirection: "row" }}>
      {names.slice(0, 5).map((n, i) => (
        <View key={i} style={{ marginLeft: i ? -6 : 0, borderRadius: 11, borderWidth: 2, borderColor: C.page }}>
          <Avatar name={n} size={18} />
        </View>
      ))}
    </View>
  );
}
function Pill({ label, tone }: { label: string; tone: "good" | "warn" | "bad" | "muted" }) {
  const t = {
    good: { bg: C.tealTint, fg: C.tealBright },
    warn: { bg: C.warnTint, fg: C.warn },
    bad: { bg: C.dangerTint, fg: C.danger },
    muted: { bg: "rgba(255,255,255,0.06)", fg: C.text2 },
  }[tone];
  return (
    <View style={[s.pill, { backgroundColor: t.bg }]}>
      <Text style={[s.pillText, { color: t.fg }]}>{label}</Text>
    </View>
  );
}
function TabButton({ label, count, on, onPress }: { label: string; count?: number; on: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[s.tab, on && s.tabOn]}>
      <Text style={[s.tabText, on && s.tabTextOn]}>{label}</Text>
      {count != null && <View style={[s.tabCount, on && s.tabCountOn]}><Text style={[s.tabCountText, on && { color: C.tealBright }]}>{count}</Text></View>}
    </Pressable>
  );
}
function Input(props: TextInputProps) {
  const [focus, setFocus] = useState(false);
  return (
    <TextInput placeholderTextColor={C.text3} {...props}
      onFocus={(e) => { setFocus(true); props.onFocus?.(e); }}
      onBlur={(e) => { setFocus(false); props.onBlur?.(e); }}
      style={[s.input, focus && { borderColor: C.borderActive }, props.style]} />
  );
}
function Center({ children }: { children: React.ReactNode }) {
  return <View style={s.center}>{children}</View>;
}
function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <View style={{ marginTop: 22 }}>
      <View style={[s.metaRow, { marginBottom: 10 }]}>
        <Text style={s.h2}>{title}</Text>
        {count != null && <View style={s.tabCount}><Text style={s.tabCountText}>{count}</Text></View>}
      </View>
      {children}
    </View>
  );
}
function Button({ label, onPress, disabled, danger, secondary }: { label: string; onPress: () => void; disabled?: boolean; danger?: boolean; secondary?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={disabled}
      style={({ pressed }) => [s.btn, danger && s.btnDanger, secondary && s.btnSecondary, pressed && !disabled && { opacity: 0.85 }, disabled && { opacity: 0.45 }]}>
      <Text style={[s.btnText, danger && { color: "#fff" }, secondary && s.btnTextSecondary]}>{label}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.page },
  page: { padding: 18, paddingBottom: 40, gap: 8, width: "100%", maxWidth: 760, alignSelf: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, backgroundColor: C.page },

  topBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingTop: 40, paddingBottom: 12, backgroundColor: C.panel, borderBottomWidth: 1, borderBottomColor: C.border },
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  logo: { width: 30, height: 30, borderRadius: 8 },
  brandSmall: { color: C.text3, fontSize: 10, fontWeight: "700", letterSpacing: 1 },
  brandName: { color: C.text, fontSize: 15, fontWeight: "700" },
  topLink: { color: C.text2, fontSize: 13, fontWeight: "600" },
  backBtn: { paddingVertical: 6, paddingRight: 10 },
  backText: { color: C.teal, fontSize: 15, fontWeight: "600" },

  loginPage: { flexGrow: 1, justifyContent: "center", padding: 20, backgroundColor: C.page },
  loginCard: { width: "100%", maxWidth: 400, alignSelf: "center", backgroundColor: C.panel, borderWidth: 1, borderColor: C.border, borderRadius: 18, padding: 24, gap: 6 },
  loginLogo: { width: 44, height: 44, borderRadius: 10, marginBottom: 10 },

  h1: { color: C.text, fontSize: 22, fontWeight: "800", letterSpacing: -0.3, marginBottom: 2 },
  h2: { color: C.text, fontSize: 16, fontWeight: "700" },
  label: { color: C.text, fontSize: 13, fontWeight: "600", marginTop: 6 },
  labelInline: { color: C.text, fontSize: 13, fontWeight: "700", marginRight: 8 },
  optional: { color: C.text3, fontWeight: "400" },
  cardLabel: { color: C.text3, fontSize: 10.5, fontWeight: "700", letterSpacing: 1, marginBottom: 4 },
  body: { color: C.text, fontSize: 15, lineHeight: 22, marginBottom: 6 },
  body2: { color: C.text2, fontSize: 13.5, lineHeight: 20 },
  bold: { color: C.text, fontWeight: "600", fontSize: 14.5 },
  muted: { color: C.text2, fontSize: 13, lineHeight: 19 },
  meta: { color: C.text3, fontSize: 12 },
  metaStrong: { color: C.text2, fontSize: 12, fontWeight: "600" },
  sep: { color: C.text3, fontSize: 12, marginHorizontal: 6 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  time: { color: C.text3, fontSize: 11.5, fontVariant: ["tabular-nums"], minWidth: 38 },
  error: { color: C.danger, fontSize: 13 },
  errorTitle: { color: C.text, fontSize: 18, fontWeight: "700", marginBottom: 6 },
  link: { color: C.teal, fontWeight: "600", fontSize: 13.5 },

  input: { backgroundColor: C.input, color: C.text, borderWidth: 1, borderColor: C.borderStrong, borderRadius: 9, paddingVertical: 11, paddingHorizontal: 12, fontSize: 15, marginTop: 6 },
  card: { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 14, marginBottom: 8 },
  rowCard: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  flowOk: { borderColor: C.borderActive, backgroundColor: "rgba(63,217,208,0.06)", marginTop: 8 },
  flowWarn: { borderColor: "rgba(224,163,74,0.35)", backgroundColor: "rgba(224,163,74,0.06)", marginTop: 8 },

  btn: { backgroundColor: C.primary, paddingVertical: 14, paddingHorizontal: 24, borderRadius: 8, alignItems: "center", marginTop: 12 },
  btnText: { color: C.primaryText, fontSize: 15.5, fontWeight: "700" },
  btnDanger: { backgroundColor: "#dc2626" },
  btnSecondary: { backgroundColor: C.card, borderWidth: 1, borderColor: C.borderStrong },
  btnTextSecondary: { color: C.text },

  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 10 },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderColor: C.borderStrong, backgroundColor: C.input, borderRadius: 999, paddingVertical: 5, paddingLeft: 5, paddingRight: 12 },
  chipOn: { backgroundColor: C.tealTint18, borderColor: C.borderActive },
  chipText: { color: C.text2, fontSize: 13, fontWeight: "500" },
  chipTextOn: { color: C.tealBright, fontWeight: "600" },

  pill: { borderRadius: 999, paddingVertical: 2, paddingHorizontal: 9 },
  pillText: { fontSize: 11, fontWeight: "600" },

  tabs: { flexDirection: "row", gap: 4, borderBottomWidth: 1, borderBottomColor: C.border, marginTop: 10, marginBottom: 12 },
  tab: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 10, paddingHorizontal: 10, borderBottomWidth: 2, borderBottomColor: "transparent", marginBottom: -1 },
  tabOn: { borderBottomColor: C.teal },
  tabText: { color: C.text2, fontSize: 13.5, fontWeight: "600" },
  tabTextOn: { color: C.text },
  tabCount: { backgroundColor: "rgba(255,255,255,0.06)", borderRadius: 999, paddingHorizontal: 6, minWidth: 20, alignItems: "center" },
  tabCountOn: { backgroundColor: C.tealTint },
  tabCountText: { color: C.text3, fontSize: 11, fontWeight: "700", lineHeight: 17 },

  extracted: { color: C.teal, fontSize: 11, fontWeight: "700", letterSpacing: 1, marginBottom: 10 },
  bullet: { flexDirection: "row", gap: 10, alignItems: "flex-start", marginBottom: 10 },
  bulletDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: C.teal, marginTop: 7 },
  line: { flexDirection: "row", gap: 10, alignItems: "flex-start", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: C.border },
  lineName: { color: C.text, fontSize: 13, fontWeight: "700" },

  recBadge: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: C.dangerTint, borderRadius: 999, paddingVertical: 6, paddingHorizontal: 14 },
  recDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: C.danger },
  recText: { color: C.danger, fontWeight: "700", fontSize: 13 },
  timer: { color: C.text, fontSize: 60, fontWeight: "200", marginVertical: 14, fontVariant: ["tabular-nums"] },
});
