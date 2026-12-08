import { markPending, clearPending } from "../pendingTake";
import { useCallback, useEffect, useRef, useState } from "react";
import ActivityStrip, { Bucket, LiveWave, NowLevel } from "../components/ActivityStrip";
import {
  Alert,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { AudioModule, RecordingPresets, setAudioModeAsync } from "expo-audio";
import type { AudioRecorder, RecordingStatus } from "expo-audio";
import { createRecordingOptions } from "expo-audio/build/utils/options";
import * as FileSystem from "expo-file-system/legacy";
import * as Clipboard from "expo-clipboard";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import SpeakerSelector from "../components/SpeakerSelector";
import PlacementPicker, { Placement } from "../components/PlacementPicker";
import Select from "../components/Select";
import QRCode from "../components/QRCode";
import SpeakerTimeline from "../components/SpeakerTimeline";
import { colorForLetter } from "../colors";
import { getSettings, getSpeakerHistory } from "../storage";
import {
  isFirebaseConfigured,
  isSignedIn,
  createLiveShare,
  updateShare,
  unpublishShare,
  uploadToPath,
  downloadUrlForPath,
  liveSegmentPath,
  liveMergedPath,
} from "../firebase";
import {
  processStop,
  processStopLive,
  transcribeExisting,
  setRecordingInProgress,
  isRecordingInProgress,
  flushLog,
} from "../recordingFlow";
import { logEvent } from "../log";
import { SEGMENT_DIR } from "../recover";
import { isPlayable } from "../mp4";
import { isCanonical, mergeAudioSegments } from "../cloud";
import { friendlyError } from "../errors";
import SignedOutBanner from "../components/SignedOutBanner";
import { alwaysPrivate } from "../placement";
import { capturePlace } from "../place";
import type { Place } from "../place";
import { notify } from "../notifications";
import { getBtMics, setBtMics } from "../micChoice";
import { Preset, deletePreset, getPresets, savePreset } from "../presets";
import {
  transcribeClipText,
  diarizeFromUrl,
  inferSpeakerMap,
  summarize,
  renderTranscript,
  nameForSpeaker,
  AAI_RATE_PER_HOUR,
  Utterance,
} from "../transcription";
import { PROMPT_PRESETS, DEFAULT_SUMMARY_PROMPT } from "../prompts";
import {
  isBatteryOptimized,
  isBatteryPromptSnoozed,
  snoozeBatteryPrompt,
  openUnrestrictedSettings,
} from "../battery";
import { DEFAULT_SETTINGS, INBOX, Recording, Settings } from "../types";
import {
  AudioInput,
  acquireWakelock,
  externalInput,
  listAudioInputs,
  isBluetooth,
  hasCallMic,
  startCallMic,
  stopCallMic,
  recordingInput,
  releaseWakelock,
  watchSilence,
  cancelSegment,
  onSegmentDue,
  scheduleSegment,
  startTakeService,
  updateTakeService,
  stopTakeService,
  hasActivity,
  consumeStopRequest,
  onStopRequested,
  monotonicMs,
  meterTick,
  measureAudio,
} from "../../modules/mixtape-wakelock";

const SEGMENT_MS = 20000; // live segment length
// Normal recordings are written in chunks this long. A file is only readable
// once the recorder closes it, so a process death (phone restart, flat battery)
// destroys whatever is still open — chunking caps that loss at one chunk
// instead of the whole session. Chunks are stitched back into one file at stop.
const SAFETY_CHUNK_MS = 180000; // 3 minutes

// Global audio mode required while recording. The mode is GLOBAL mutable state,
// so it's re-asserted at every record start — any code that sets the mode
// without shouldPlayInBackground (expo-audio resets omitted fields) would
// otherwise make the native recorder pause the moment the screen locks.
// Mono. The phone's own mic already hands us the same room mix on both
// channels, so stereo bought nothing — and a mono-only USB mic can be ruled
// out entirely when the recorder insists on two channels, which silently
// sends the take back to the built-in mic. Half the bytes, too.
const RECORDING_OPTIONS = {
  ...RecordingPresets.HIGH_QUALITY,
  numberOfChannels: 1,
  // Needed for the dead-input check at each segment boundary below.
  isMeteringEnabled: true,
};

// NOTE: getStatus().metering is Android's MediaRecorder.getMaxAmplitude, the
// peak SINCE THE PREVIOUS READ, and the first read of a new recorder is 0 by
// definition — which expo-audio reports as -160.0. The segment probe below
// reads once per segment, so it only ever made first reads: a 30-minute take
// whose segments measured -22 to -25 dBFS logged -160.0 at every one, and
// acting on that switched a working dongle to the built-in mic. A probe of
// this phone's recorder (Settings, Test microphone level) gives real levels
// from the second read on. The live meter therefore primes each recorder and
// samples continuously; the boundary probe is still not acted on.
// There is deliberately no settle delay before re-preparing. It was a guess at
// the USB failure, it did not fix it, and it was a JS setTimeout sitting in the
// roll path — which React Native suspends in the background, defeating the
// whole point of driving the roll natively. Single-file mode is the answer for
// the dongle; this path must contain no JS timer at all.
// How long after a segment starts to look at its level. Long enough for the
// route to settle, short enough to lose one segment rather than a session.
const SEG_PROBE_MS = 2000;
// The activity strip's bucket, and how often the meter samples while the
// screen is on. React Native runs no timers in the background, so screen-off
// stretches have no samples and show as unknown rather than as quiet.
const BUCKET_MS = 30000;
/** -60..0 dBFS as 0..1; expo-audio's -160 (a zero read) is 0. */
const dbLevel = (db: number) => Math.max(0, Math.min(1, (db + 60) / 60));
// The live meter reads peaks (getMaxAmplitude); a measured chunk gives RMS,
// the waveform's measure. Speech peaks sit well above its RMS, so without
// this a bar would visibly drop when its chunk is measured. Provisional: the
// Settings probe records both on the same audio, to calibrate it.
const PEAK_OVER_RMS_DB = 12;
const METER_MS = 80; // ~12 reads a second: the live wave scrolls at this pace
// Single-file mode has no boundary to notice a dead recorder at, so the file
// itself is the evidence: a take once wrote 7 minutes of a 2-hour session and
// reported the full duration, and nothing saw it. Checked on the native tick,
// so it still runs with the screen off.
const LIVENESS_MS = 60000;
// Three checks with no growth at all. A live recorder writes ~16KB/s, so three
// minutes of exactly zero bytes is not buffering — it has stopped.
const LIVENESS_DEAD_CHECKS = 3;

const RECORDING_AUDIO_MODE = {
  playsInSilentMode: true,
  allowsRecording: true,
  allowsBackgroundRecording: true,
  // Without this, expo-audio pauses the recorder the moment the screen
  // locks (OnActivityEntersBackground). This is what keeps it running.
  shouldPlayInBackground: true,
};
// With the app's own microphone service held for the take, expo-audio's must
// stay out of it: it stops itself at every segment boundary and is refused
// when it tries to start again in the background.
const OWN_SERVICE_AUDIO_MODE = {
  ...RECORDING_AUDIO_MODE,
  allowsBackgroundRecording: false,
};
// How long a place fix may take before the take goes without one.
const PLACE_TIMEOUT_MS = 20000;
// Longest wait for the last live segment's text before the save goes on.
const FINAL_TEXT_TIMEOUT_MS = 60000;
// Longest one live-link write may hold up the next.
const SHARE_WRITE_TIMEOUT_MS = 10000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// How soon to try again when no segment would arm, rather than a whole chunk.
const ARM_RETRY_MS = 5000;
// A take shorter than this is an accidental Start/Stop. The recorder often
// cannot finish a file that short, which then lands as a "damaged" entry.
const MIN_TAKE_MS = 1500;
// The clock alone never discards a take: on an APK without the monotonic
// clock a wall-clock correction can make a long take read as zero. A take is
// dropped only when its audio is also tiny (about 2 s of AAC plus header).
const MAX_SHORT_TAKE_BYTES = 40_000;
async function audioBytes(uris: string[]): Promise<number> {
  let n = 0;
  for (const u of uris) {
    try { const i = await FileSystem.getInfoAsync(u); n += i.exists ? (i as any).size ?? 0 : 0; } catch { return Infinity; }
  }
  return n;
}

// The recorder lives at module scope, not in useAudioRecorder: the hook
// releases it when the screen unmounts, and a swipe from recents, a render
// error in any tab or the storage move all unmount it — which reset the
// recorder mid-file and ended the take with nothing saved. Created on first
// mount: the constructor needs an activity, which a headless start lacks.
let sharedRecorder: AudioRecorder | null = null;
const noop = () => {};
// Native events go to whichever screen instance currently owns the take.
const handlers: {
  status: (s: RecordingStatus) => void;
  segmentDue: (token: number) => void;
  stopRequested: () => void;
} = { status: noop, segmentDue: noop, stopRequested: noop };
// Set when the screen unmounted mid-take with no activity to stop the
// recorder through (a swipe from recents). The next mount finishes it.
let orphanFinish: (() => Promise<void>) | null = null;
// The take that owns the service, the wakelock and the in-progress flag.
// Module-level, like those: a save finishing in a screen instance that has
// since unmounted must not release them from a take started on a new one.
let currentTake = 0;

/** Whether expo-audio's recorder calls can run. A build without the native
 *  check is probed: constructing a recorder needs an activity, and nothing
 *  else about it has side effects. */
function activityAvailable(): boolean {
  const known = hasActivity();
  if (known !== null) return known;
  try {
    new AudioModule.AudioRecorder(createRecordingOptions(RECORDING_OPTIONS)).release();
    return true;
  } catch {
    return false;
  }
}

function getRecorder(): AudioRecorder {
  if (!sharedRecorder) {
    sharedRecorder = new AudioModule.AudioRecorder(
      createRecordingOptions(RECORDING_OPTIONS)
    );
    sharedRecorder.addListener("recordingStatusUpdate", (s) => handlers.status(s));
    onSegmentDue((t) => handlers.segmentDue(t));
    onStopRequested(() => handlers.stopRequested());
  }
  return sharedRecorder;
}
import type { RootStackParamList } from "../../App";

type Nav = NativeStackNavigationProp<RootStackParamList>;

// 10h is AssemblyAI's ceiling — anything longer can't be transcribed at all,
// so it's the top of the range rather than a value you can overshoot.
const DURATION_PRESETS = [0.5, 1, 2, 3, 5, 10];
// "Auto" is first and is the default: a forgotten language setting used to
// force the wrong one onto the whole recording.
const LANGUAGES = ["Auto", "English", "French", "Spanish", "German", "Arabic"];
// What a language chip shows: the row fits on one line this way. The value
// stored and sent stays the full name.
const LANG_SHORT: Record<string, string> = {
  Auto: "🌐 Auto",
  English: "🇬🇧 EN",
  French: "🇫🇷 FR",
  Spanish: "🇪🇸 ES",
  German: "🇩🇪 DE",
  Arabic: "🇸🇦 AR",
};

function fmt(t: number) {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

export default function RecordScreen() {
  const navigation = useNavigation<Nav>();
  // The status listener delegates through a ref so it always runs the latest
  // closure (stop/refs), not the one captured on first render.
  const onRecStatusRef = useRef<(s: RecordingStatus) => void>(() => {});
  const [recorder] = useState(getRecorder);

  const [lastRec, setLastRec] = useState<Recording | null>(null);
  const [count, setCount] = useState(1);
  const [names, setNames] = useState<(string | null)[]>([null]);
  const [folder, setFolder] = useState(INBOX);
  const [isPrivate, setIsPrivate] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  // One line of context for the archive. Editable while recording, because
  // what a conversation turns out to be about is often clear only part way in.
  const [note, setNote] = useState("");
  // Is the owner one of the voices? Default yes; one tap says no for a
  // conference or someone else's meeting. Answered here because this is the
  // one moment it is certainly known. Never gates recording.

  const [durationH, setDurationH] = useState(2);
  const [language, setLanguage] = useState("Auto");
  const [speakerHist, setSpeakerHist] = useState<string[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);

  const [presets, setPresets] = useState<Preset[]>([]);
  // The preset the current settings came from, if any. Deliberately not
  // persisted: arriving at the screen starts with nothing selected.
  const [applied, setApplied] = useState<Preset | null>(null);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  // The plugged-in mic, or null when we're on the phone's own mic.
  const [mic, setMic] = useState<AudioInput | null>(null);
  const extRef = useRef<AudioInput | null>(null);
  // Fallback for builds without the native input list: what the recorder
  // actually ended up routed to, which is only knowable mid-take.
  const [routed, setRouted] = useState<{ name: string; ext: boolean } | null>(
    null
  );
  // Bluetooth devices ticked "always use when connected" (see micChoice).
  const [btMics, setBtMicsState] = useState<string[]>([]);
  const btMicsRef = useRef<string[]>([]);
  // A pick for the next recording only, never stored: "phone" to stay on the
  // phone mic despite an always-device, or a Bluetooth device's name.
  // Cleared when the take ends.
  const [, setMicOnceState] = useState<string | null>(null);
  const micOnceRef = useRef<string | null>(null);
  const [inputs, setInputs] = useState<AudioInput[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  // What the take is really recording from, read back from Android.
  const [actual, setActual] = useState<{ name: string; type: string } | null>(null);
  const actualSigRef = useRef("");
  // The mic asked for at take start; null for the phone's own.
  const takeWantRef = useRef<AudioInput | null>(null);
  // Stretches recorded on the phone mic although another was chosen.
  const offMicRef = useRef<{ from: number; to?: number }[]>([]);
  const offReadsRef = useRef(0);
  const routeCheckedAtRef = useRef(0);
  const offWarnedRef = useRef(false);

  const [isRecording, setIsRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [status, setStatus] = useState("");
  // Trouble during the take, shown on screen as well as in a notification:
  // with notifications denied the notification alone says nothing.
  const [warning, setWarning] = useState("");

  const [liveMode, setLiveMode] = useState(false);
  const [shareLive, setShareLive] = useState(false);
  const [diarizeOn, setDiarizeOn] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [diarUtt, setDiarUtt] = useState<Utterance[]>([]);
  const [diarMap, setDiarMap] = useState<Record<string, string> | undefined>(
    undefined
  );
  const [diarPasses, setDiarPasses] = useState(0);
  const [diarCost, setDiarCost] = useState(0);
  const [diarBusy, setDiarBusy] = useState(false);
  const diarOnRef = useRef(false);
  const diarBusyRef = useRef(false);
  const diarDelayRef = useRef(30000);
  const diarTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const diarUploadedRef = useRef(0);
  const liveOn = useRef(false); // true while a live session is active
  const segUris = useRef<string[]>([]);
  const segTextRef = useRef<string[]>([]);
  const segTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recIdRef = useRef("");
  const liveShareId = useRef<string | null>(null);

  const [livePromptKey, setLivePromptKey] = useState("summary");
  const [livePrompt, setLivePrompt] = useState(DEFAULT_SUMMARY_PROMPT);
  const [liveAnswer, setLiveAnswer] = useState("");
  const [liveAsking, setLiveAsking] = useState(false);
  const [liveUrl, setLiveUrl] = useState("");

  const tick = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedRef = useRef(0);
  const startMsRef = useRef(0);
  const recordingRef = useRef(false); // true only during a normal (non-live) take
  const chunkedRef = useRef(false); // normal take recording in safety chunks
  const segMsRef = useRef(SEGMENT_MS); // current chunk length (live vs safety)
  const rollingRef = useRef(false); // a roll is in flight; ignore native finishes
  const pausedRef = useRef(false); // live mode: stop the segment chain at a roll
  const pausedMsRef = useRef(0); // live mode: total time spent paused
  const pauseStartRef = useRef(0);
  // Files this screen stopped itself. Their "finished" event can arrive after
  // the next segment has started; anything else finishing is not ours.
  const ownStopsRef = useRef(new Set<string>());
  const segLiveRef = useRef(false); // a segment is prepared or recording
  const takeInputRef = useRef<string | undefined>(undefined); // mic at take start
  const inputsSigRef = useRef(""); // last input list logged
  // Fixed for the take, unlike liveOn/chunkedRef, which drop at Stop while
  // the marker still has to describe the segments until the save.
  const takeModeRef = useRef<"single" | "chunked" | "live">("single");
  const takeSeqRef = useRef(0); // this instance's take, from currentTake
  const silenceWarnedRef = useRef(false); // isClientSilenced warning, once per take
  const micFallbackWarnedRef = useRef(false); // mic trouble warning, once per take
  const segArmedAtRef = useRef(0); // when the current segment started recording
  const liveSizeRef = useRef(0); // last observed size of the single-file take
  const liveStuckRef = useRef(0); // consecutive checks with no growth
  const liveWarnedRef = useRef(false);
  // Bumped by every start, stop, pause and discard. Async work started before
  // the bump must not touch the recorder afterwards: without this, a segment
  // armed during a stop would start recording after the take had ended.
  const takeGenRef = useRef(0);
  // Identifies the tick the recorder is currently waiting on. A tick carrying
  // any other token belongs to a boundary that has already passed, or to a
  // take that has ended, and must be ignored — cancellation cannot retract an
  // event that has already been emitted.
  const segTokenRef = useRef(0);
  // One roll at a time. Stop and Pause both call rollSegment directly, and two
  // rolls overlapping would stop the same recorder twice and copy the same
  // source file twice, duplicating or losing a segment.
  const rollQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Captured when a take starts, so the fix reflects where it happened rather
  // than where the phone was when it stopped. Never blocks starting.
  const placeRef = useRef<Place | undefined>(undefined);
  const placeGenRef = useRef(0); // bumped by every start, stop and discard
  // Whether the take may have a public live page: not once it is private or
  // in an always-private folder, which can both change mid-take.
  const shareOkRef = useRef(true);
  const shareChainRef = useRef<Promise<void>>(Promise.resolve());
  const durationRef = useRef(durationH);
  useEffect(() => {
    durationRef.current = durationH;
  }, [durationH]);

  // Fires when the native recorder finishes. Our own stops are recognised by
  // their file; anything else is the recorder's backstop timer, a recorder
  // error, or expo-audio's notification Stop on a build without our service.
  // None of those is the time limit, so none is saved as the planned length.
  onRecStatusRef.current = (s: RecordingStatus) => {
    if (!s.isFinished) return;
    if (s.url && ownStopsRef.current.delete(s.url)) return;
    if (recordingRef.current && !liveOn.current && !chunkedRef.current) {
      logEvent(
        s.hasError
          ? `recorder error, saving what was recorded: ${s.error ?? "unknown"}`
          : activeMs() >= durationRef.current * 3600000 - 5000
            ? `cap ${durationRef.current}h reached (recorder timer) → saving`
            : "recorder stopped from outside (notification), saving"
      );
      stop();
      return;
    }
    if (!(liveOn.current || chunkedRef.current) || pausedRef.current || rollingRef.current) return;
    if (s.hasError) {
      logEvent(`seg${segUris.current.length} recorder error: ${s.error ?? "unknown"}; rolling`);
      rollSegment(false);
      return;
    }
    // The backstop fires 10 s after the segment was due, so a finish well
    // before that came from outside. Without our own service it is most
    // likely expo-audio's notification Stop, and the user asked to stop.
    //
    // With our service held, that Stop does not exist — the notification's
    // Stop arrives through onStopRequested instead — so an early finish is
    // the platform closing the recorder: mic contention with another app, or
    // an OEM audio-policy stop. Ending the take there used to throw away the
    // rest of it: ninety seconds into chunk forty of a four-hour interview,
    // two hours were saved and nothing after was recorded, with the screen
    // off and no one told. Rolling keeps what this segment captured and
    // starts the next; the worst a wrong guess costs is a short segment.
    if (monotonicMs() - segArmedAtRef.current < segMsRef.current) {
      if (!ownServiceRef.current) {
        logEvent("recorder stopped from outside mid-segment, no own service: ending the take");
        stop();
        return;
      }
      logEvent(`seg${segUris.current.length} recorder finished early with the service held; rolling`);
      rollSegment(false);
      return;
    }
    // A chunk hit its native backstop because the roll was late (Doze).
    // Roll it now rather than letting the chain die silently.
    rollSegment(false);
  };

  // The notification's Stop & save.
  const onStopRequestRef = useRef<() => void>(() => {});
  onStopRequestRef.current = () => {
    if (!(recordingRef.current || liveOn.current || chunkedRef.current)) return;
    logEvent("stop from the notification");
    stop();
  };
  // Guards re-entry into start() across its awaits; see start().
  const startingRef = useRef(false);
  // The activity strip: level samples per 30 s bucket of active time, and
  // the stretches Android cut the mic. Cuts are kept as intervals because
  // their events still arrive with the screen off, when no sampling runs.
  const meter = useRef<ReturnType<typeof setInterval> | null>(null);
  // The native tick that keeps sampling with the screen off; its stop.
  const meterNative = useRef<(() => void) | null>(null);
  const samplesRef = useRef(new Map<number, { sum: number; n: number; zero: number }>());
  const cutsRef = useRef<{ from: number; to: number | null }[]>([]);
  const cutNowRef = useRef(false);
  const nowRef = useRef<{ level: number; at: number }>({ level: 0, at: 0 });
  // The last few seconds of reads, for the live wave beside the strip.
  const recentRef = useRef<{ level: number; db: number; at: number }[]>([]);
  const primedForRef = useRef(-1);
  // Levels measured from each chunk's saved file, per 30 s bucket (mean
  // squares of whole seconds), and where each chunk began in take time.
  const fileLvRef = useRef(new Map<number, { sum: number; n: number; zero: number }>());
  const segStartRef = useRef(new Map<number, number>());
  const primedAtRef = useRef(0);
  // Chunks of this take that were recorded and then could not be kept. They
  // are not in segUris, so without this count the saved take reads as whole.
  const lostSegRef = useRef(0);
  // Whether the app's own microphone service holds the current take. Decides
  // what an unexplained recorder finish means; see onRecStatusRef.
  const ownServiceRef = useRef(false);
  const stopRef = useRef<() => Promise<void>>(async () => {});
  stopRef.current = stop;
  const markerRef = useRef<() => Promise<void>>(async () => {});
  markerRef.current = writeMarker;

  useEffect(() => {
    handlers.status = (s) => onRecStatusRef.current(s);
    handlers.segmentDue = (t) => onSegmentDueRef.current(t);
    handlers.stopRequested = () => {
      consumeStopRequest();
      onStopRequestRef.current();
    };
    // A Stop tapped before this screen existed belongs to the take finished
    // just below, or to none.
    consumeStopRequest();
    if (orphanFinish) {
      const finish = orphanFinish;
      orphanFinish = null;
      logEvent("finishing the take a closed record screen left running");
      finish().catch(() => {});
    }
    return () => {
      if (!(recordingRef.current || liveOn.current || chunkedRef.current)) return;
      logEvent("record screen unmounted mid-take");
      const finish = () => stopRef.current();
      if (activityAvailable()) {
        // A render error, the storage move, a recreated activity: the
        // recorder can still be stopped, so save the take now.
        finish().catch(() => {});
        return;
      }
      // No activity, so expo-audio refuses every recorder call, a stop
      // included. A segmented take stops at the end of its segment and is
      // saved when the app is reopened. A single file runs on to its limit,
      // which the recorder's own timer enforces without an activity; its
      // finish event, still routed here, saves it then.
      if (!recordingRef.current) handlers.status = noop;
      handlers.segmentDue = noop;
      handlers.stopRequested = noop;
      cancelSegment();
      orphanFinish = finish;
      updateTakeService("Open Mixtape to save this recording");
    };
  }, []);

  useEffect(() => {
    (async () => {
      const perm = await AudioModule.requestRecordingPermissionsAsync();
      if (!perm.granted) Alert.alert("Microphone permission denied");
      // Remounted mid-take: the take set its own mode, keep it.
      if (!isRecordingInProgress()) await setAudioModeAsync(RECORDING_AUDIO_MODE);
      setSpeakerHist(await getSpeakerHistory());
      setSettings(await getSettings());
      setPresets(await getPresets());
    })();
  }, []);

  // The native tick is the only thing that still fires once the activity is
  // backgrounded. Guarded on elapsed time rather than trusting the tick: a
  // delayed or repeated event must not cut a segment short.
  const onSegmentDueRef = useRef<(token: number) => void>(() => {});
  onSegmentDueRef.current = (token: number) => {
    if (token !== segTokenRef.current) return; // a tick that already passed
    if (liveOn.current || chunkedRef.current) {
      if (rollingRef.current || pausedRef.current) return;
      rollSegment(false);
      return;
    }
    // Single-file mode: the same tick is the liveness check and the time
    // limit, which therefore follows a limit changed mid-take.
    if (!recordingRef.current) return;
    if (!pausedRef.current && activeMs() >= durationRef.current * 3600000) {
      logEvent(`cap ${durationRef.current}h reached → stopping`);
      stop();
      return;
    }
    // While paused the file legitimately stops growing. Keep the chain alive
    // without counting it, or the check dies for the rest of the take.
    if (pausedRef.current) {
      liveStuckRef.current = 0;
      armLiveness();
      return;
    }
    checkStillRecording();
  };

  function armLiveness() {
    if (!recordingRef.current) return;
    const token = ++segTokenRef.current;
    const left = durationRef.current * 3600000 - activeMs();
    scheduleSegment(Math.max(1000, Math.min(LIVENESS_MS, left)), token);
  }

  /** Time recorded so far by the take's clock (monotonicMs: a wall-clock
   *  correction does not move it), pauses excluded. Unlike
   *  elapsedRef it is right after the JS tick was suspended. */
  function activeMs(): number {
    const end = pausedRef.current ? pauseStartRef.current : monotonicMs();
    return Math.max(0, end - startMsRef.current - pausedMsRef.current);
  }

  /** Is the file still growing? If not, the recorder has stopped writing. */
  async function checkStillRecording() {
    let size = 0;
    try {
      const uri = recorder.uri;
      if (uri) {
        const info = await FileSystem.getInfoAsync(uri);
        size = info.exists ? (info as any).size ?? 0 : 0;
      }
    } catch {
      armLiveness();
      return;
    }
    if (size > liveSizeRef.current) {
      liveSizeRef.current = size;
      liveStuckRef.current = 0;
    } else {
      liveStuckRef.current += 1;
    }
    if (liveStuckRef.current >= LIVENESS_DEAD_CHECKS && !liveWarnedRef.current) {
      liveWarnedRef.current = true;
      logEvent(`recorder stopped writing, stuck at ${size} bytes`);
      // Warn, do not stop. Stopping on this signal would truncate a healthy
      // recording if the size ever reads stale, and the audio already written
      // is saved by the normal stop either way — so a false positive here
      // must cost a notification, never a conversation.
      setWarning("The recording file has not grown for several minutes. The recorder may have stopped: check, and stop and restart if needed.");
      notify(
        "Recording may have stopped",
        "The recording file has not grown for several minutes. Open Mixtape and check."
      ).catch(() => {});
    }
    armLiveness();
  }

  // A VoIP call takes the mic and Android feeds this app silence instead of
  // failing, so a take during a WhatsApp or Meet call records a well-formed
  // empty file. Say so while it is still happening — afterwards the only
  // evidence is a file with nothing in it.
  useEffect(
    () =>
      watchSilence((silenced) => {
        logEvent(`mic silenced=${silenced}`);
        if (!isRecordingInProgress()) return;
        const at = activeMs();
        if (silenced && !cutNowRef.current) cutsRef.current.push({ from: at, to: null });
        if (!silenced) {
          const last = cutsRef.current[cutsRef.current.length - 1];
          if (last && last.to == null) last.to = at;
        }
        cutNowRef.current = silenced;
        setWarning((w) =>
          silenced
            ? "Nothing is being recorded: Android has cut the microphone (another app has it, or a call is running). Keep Mixtape on screen; the take records silence until then."
            : w.startsWith("Nothing is being recorded") ? "Microphone is back. The take was silent for a while." : w
        );
        // A notification, not an Alert: this fires precisely when another app
        // has taken the mic, which means that app is in front and an Alert
        // would be drawn behind it. It also re-arms on each segment, so only
        // say it once per take.
        if (silenced && !silenceWarnedRef.current) {
          silenceWarnedRef.current = true;
          notify(
            "Nothing is being recorded",
            "Android has cut the microphone: another app has it, or Mixtape went to the background in a live session. Open Mixtape and keep it on screen. The recording is running but empty until then."
          ).catch(() => {});
        }
      }),
    []
  );

  // Watch for the dongle being plugged in or pulled out. Cheap local query,
  // so polling beats wiring up a native device-change callback.
  useEffect(() => {
    getBtMics().then((names) => {
      btMicsRef.current = names;
      setBtMicsState(names);
      refreshMic();
    });
    refreshMic();
    const t = setInterval(refreshMic, 2500);
    return () => clearInterval(t);
  }, []);

  /** The mic for the next recording only: a Bluetooth device's name, or
   *  "phone". Not stored, and cleared when the take ends. */
  function chooseOnce(pick: string | null) {
    micOnceRef.current = pick;
    setMicOnceState(pick);
    logEvent(`mic choice for next take: ${pick ?? "default"}`);
    refreshMic();
  }

  /** Ticks or unticks "always use when connected" for one device. */
  function toggleAlways(name: string) {
    const on = btMicsRef.current.includes(name);
    const next = on ? btMicsRef.current.filter((n) => n !== name) : [...btMicsRef.current, name];
    btMicsRef.current = next;
    setBtMicsState(next);
    setBtMics(next);
    logEvent(`mic always: ${name} ${on ? "off" : "on"}`);
    refreshMic();
  }

  /** Bluetooth names the next take may use, most specific first. */
  function btAllowed(): string[] {
    const once = micOnceRef.current;
    if (once === "phone") return [];
    return once ? [once] : btMicsRef.current;
  }

  /**
   * Which microphone we'd record with. Asks the system directly rather than
   * going through expo-audio: its getAvailableInputs() hides USB devices, and
   * its getCurrentInput() pins the built-in mic as the preferred device when
   * nothing is recording yet, which would route a take away from the dongle.
   */
  function refreshMic() {
    // The whole list, logged when it changes: a mic that is not picked up
    // shows here with the type Android gave it.
    const all = listAudioInputs();
    const sig = all.map((i) => `${i.id}:${i.name}:${i.type}:${i.channels.join("/")}`).join(", ");
    if (sig !== inputsSigRef.current) {
      inputsSigRef.current = sig;
      logEvent(`mic inputs: ${sig || "(none listed)"}`);
      setInputs(all);
    }
    const ext = externalInput(btAllowed());
    extRef.current = ext;
    setMic(ext);
  }

  /**
   * Point the recorder at the dongle. Android usually routes to USB on its own,
   * but saying so explicitly survives anything that pinned the built-in mic.
   * Must run after prepareToRecordAsync: with no prepared recorder underneath,
   * expo-audio's setInput silently does nothing.
   */
  /**
   * Read back the device the take is actually on. Only used where the native
   * list isn't available, and only once the route has settled: asking too
   * early makes expo-audio pin the built-in mic as the preferred device,
   * which would drag a live take off the dongle.
   */
  async function probeRoutedMic() {
    try {
      // Safe with a dongle too: it was set as the preferred device, so this
      // reads it back instead of pinning the built-in mic.
      const input: any = await recorder.getCurrentInput();
      logEvent(`mic: recorder reports ${input?.name ?? "?"} type=${input?.type ?? "?"} uid=${input?.uid ?? "?"}`);
      if (extRef.current) return;
      if (!input?.name) return;
      setRouted({
        name: String(input.name),
        ext: input.type !== "MicrophoneBuiltIn",
      });
    } catch {}
  }

  function preferExternalMic() {
    const ext = extRef.current;
    if (!ext) return;
    try {
      recorder.setInput(String(ext.id));
    } catch {
      // A device that refuses to be the preferred input is not worth failing
      // the recording over — the system routing still applies. expo-audio
      // throws here for a classic Bluetooth headset; startCallMic below is
      // what brings that one up.
    }
    if (isBluetooth(ext.type)) {
      const ok = startCallMic(ext.id);
      logEvent(`mic: bluetooth ${ext.name} call route ${ok ? "requested" : "refused"}`);
    } else {
      stopCallMic();
    }
  }

  /**
   * Reads back the mic the take is really on and notes stretches where the
   * phone's own mic stood in for the chosen one: Android swaps silently when
   * a Bluetooth mic drops out of range or a dongle fails. Two reads in a row
   * (a few seconds) before calling it, since a route takes a moment to
   * settle when a chunk starts. Called from sampleLevel, so it runs with the
   * screen off too.
   */
  function checkRoute() {
    const now = monotonicMs();
    if (now - routeCheckedAtRef.current < 2000) return;
    routeCheckedAtRef.current = now;
    const r = recordingInput();
    if (!r) return;
    const sig = `${r.name}:${r.type}`;
    if (sig !== actualSigRef.current) {
      actualSigRef.current = sig;
      logEvent(`mic routed: ${r.name} type=${r.type} id=${r.id}`);
      setActual({ name: r.name, type: r.type });
    }
    const want = takeWantRef.current;
    const off = !!want && r.type === "builtin";
    const open = offMicRef.current.find((o) => o.to == null);
    if (off) {
      offReadsRef.current += 1;
      if (offReadsRef.current >= 2 && !open) {
        offMicRef.current.push({ from: activeMs() });
        logEvent(`mic: on the phone mic, not ${want!.name}`);
        if (!offWarnedRef.current) {
          offWarnedRef.current = true;
          setWarning(`${want!.name} is not being used: this part is recording on the phone's own mic.`);
          notify(
            "Recording on the phone mic",
            `${want!.name} is not being used, so the recording continues on the phone's own mic.`
          ).catch(() => {});
        }
      }
    } else {
      offReadsRef.current = 0;
      if (open) {
        open.to = activeMs();
        logEvent(`mic: back on ${r.name}`);
      }
    }
  }

  function applyPreset(p: Preset) {
    setDurationH(p.durationH);
    setNames(p.names);
    setCount(p.names.length);
    setLanguage(p.language);
    setFolder(p.folder);
    setTags(p.tags);
    setIsPrivate(p.private);
    setApplied(p);
    setSavingPreset(false);
  }

  /** Everything a preset covers, as it stands right now. */
  function currentAs(name: string): Preset {
    return {
      name,
      durationH,
      names,
      language,
      folder,
      tags,
      private: isPrivate,
    };
  }

  /**
   * Whether the settings still match the preset they came from. Comparing the
   * values beats intercepting every setter: whatever moves a field — a chip,
   * the speaker rows, the placement picker — shows up here.
   */
  function matchesPreset(p: Preset) {
    const tagsOf = (t: string[]) => [...t].sort().join("\u0000");
    return (
      p.durationH === durationH &&
      p.language === language &&
      p.folder === folder &&
      p.private === isPrivate &&
      p.names.length === names.length &&
      p.names.every((n, i) => (n ?? "") === (names[i] ?? "")) &&
      tagsOf(p.tags) === tagsOf(tags)
    );
  }

  const onPreset = applied !== null && matchesPreset(applied);

  async function updatePreset(target: Preset) {
    const next = currentAs(target.name);
    setPresets(await savePreset(next));
    setApplied(next);
  }

  function presetMenu(target: Preset) {
    Alert.alert(target.name, undefined, [
      {
        text: "Update to current settings",
        onPress: () => updatePreset(target),
      },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => confirmDeletePreset(target),
      },
      { text: "Cancel", style: "cancel" },
    ]);
  }

  async function storePreset() {
    const name = presetName.trim();
    setPresetName("");
    setSavingPreset(false);
    if (!name) return;
    const next = currentAs(name.slice(0, 24));
    setPresets(await savePreset(next));
    setApplied(next);
  }

  function confirmDeletePreset(p: Preset) {
    Alert.alert(`Delete "${p.name}"?`, "The preset only, not any recording.", [
      { text: "Keep", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          setPresets(await deletePreset(p.name));
          setApplied((cur) => (cur?.name === p.name ? null : cur));
        },
      },
    ]);
  }

  // Mirrors the recording state into module scope so the cache tools in
  // Settings never offer to delete the take that's still being written.
  function markRecording(on: boolean) {
    setIsRecording(on);
    setRecordingInProgress(on);
  }

  /**
   * Holds the app's own microphone service for the take. Must run while the
   * app is on screen, which a tap on Start guarantees.
   */
  /** Returns whether the app's own microphone service is held for the take.
   *  Without it, a recorder restarted in the background is fed silence (see
   *  MixtapeRecordingService), so segmented recording is not safe. */
  async function beginTake(): Promise<boolean> {
    currentTake += 1;
    takeSeqRef.current = currentTake;
    // A Stop left from an earlier take must not end this one.
    consumeStopRequest();
    const own = await startTakeService("Recording");
    ownServiceRef.current = own;
    await setAudioModeAsync(own ? OWN_SERVICE_AUDIO_MODE : RECORDING_AUDIO_MODE);
    logEvent(own ? "take service held" : "take service unavailable, using expo-audio's");
    return own;
  }

  /** Everything a take holds, released once it is saved — not at Stop, so
   *  the upload and merge keep the CPU and the network. */
  function endTake(seq = takeSeqRef.current) {
    // A save can outlast its take: a new take started meanwhile owns all of
    // this now, and must not lose its service when the old save finishes.
    if (seq !== currentTake) return;
    stopCallMic();
    if (micOnceRef.current) {
      micOnceRef.current = null;
      setMicOnceState(null);
      refreshMic();
    }
    deactivateKeepAwake();
    releaseWakelock();
    stopTakeService();
    setRecordingInProgress(false);
  }

  /** Stops the recorder, noting the file so its late event is not mistaken
   *  for someone else stopping it. */
  async function stopRecorder() {
    const u = recorder.uri;
    if (u) ownStopsRef.current.add(u);
    await recorder.stop();
  }

  /** (Re)writes the interrupted-take marker from what the take is now. */
  async function writeMarker() {
    const startedAt = takeStartRef.current;
    if (!startedAt) return;
    const segmented = takeModeRef.current !== "single";
    if (!segmented && !recorder.uri) return;
    await markPending({
      cacheUri: segmented ? "" : recorder.uri ?? "",
      startedAt,
      plannedDurationHours: durationRef.current,
      speakers: resolveSpeakers(),
      folder,
      language,
      note,
      private: isPrivate,
      tags,
      place: placeRef.current,
      inputName: takeInputRef.current,
      meIncluded: meFromSlots(),
      ...(segmented ? { segments: [...segUris.current], live: takeModeRef.current === "live" } : {}),
      ...(liveShareId.current ? { shareId: liveShareId.current } : {}),
    });
  }

  /** Where the take happened. Never blocks starting and gives up after
   *  PLACE_TIMEOUT_MS. A fix landing after the take ended, or after the next
   *  one began, is dropped: it would rewrite a marker already cleared. */
  function startPlaceCapture() {
    placeRef.current = undefined;
    const gen = ++placeGenRef.current;
    Promise.race([capturePlace(), sleep(PLACE_TIMEOUT_MS).then(() => undefined)])
      .then((p) => {
        if (p && gen === placeGenRef.current) {
          placeRef.current = p;
          markerRef.current();
        }
      })
      .catch(() => {});
  }

  /** Live-link writes go out one after another, so removing the page is
   *  never overtaken by an update, which would put it back (the update is a
   *  merge). Each waits at most SHARE_WRITE_TIMEOUT_MS for the one before. */
  function queueShare(op: () => Promise<void>) {
    shareChainRef.current = shareChainRef.current.then(() =>
      Promise.race([op().catch(() => {}), sleep(SHARE_WRITE_TIMEOUT_MS)])
    );
  }

  /** Updates the live page, unless the take has become private since. */
  function pushLive(data: Record<string, unknown>) {
    const id = liveShareId.current;
    if (!id || !shareOkRef.current) return;
    queueShare(async () => {
      if (liveShareId.current === id && shareOkRef.current) await updateShare(id, data);
    });
  }

  /** Takes the live page down; nothing is written to it afterwards. */
  function closeLiveShare(why: string) {
    const id = liveShareId.current;
    if (!id) return;
    liveShareId.current = null;
    setLiveUrl("");
    logEvent(`live link removed: ${why}`);
    queueShare(() => unpublishShare(id));
    markerRef.current();
  }

  /** A take that cannot fit fails at the save, hours later. Says so now. */
  async function warnIfLowSpace(hours: number) {
    try {
      const free = await FileSystem.getFreeDiskStorageAsync();
      // About 58 MB an hour at this bitrate. A single file is moved at the
      // save, but a segmented take holds its segments and the merged file
      // at once, so this keeps room for twice that.
      const need = hours * 58e6 * 2;
      if (free < need) {
        logEvent(`low storage at start: ${Math.round(free / 1e6)} MB free, ${hours}h take needs ~${Math.round(need / 1e6)} MB`);
        setStatus(`Only ${(free / 1e9).toFixed(1)} GB free: a ${hours}h recording may not fit.`);
      }
    } catch {}
  }

  /** Per-take state every mode starts from. */
  function resetTakeState(mode: "single" | "chunked" | "live") {
    takeModeRef.current = mode;
    samplesRef.current = new Map();
    cutsRef.current = [];
    cutNowRef.current = false;
    nowRef.current = { level: 0, at: 0 };
    recentRef.current = [];
    primedForRef.current = -1;
    fileLvRef.current = new Map();
    segStartRef.current = new Map();
    lostSegRef.current = 0;
    takeStartRef.current = new Date().toISOString();
    startMsRef.current = monotonicMs();
    pausedRef.current = false;
    pausedMsRef.current = 0;
    ownStopsRef.current.clear();
    segLiveRef.current = false;
    takeInputRef.current = extRef.current?.name;
    const ext = extRef.current;
    takeWantRef.current = ext;
    offMicRef.current = [];
    offReadsRef.current = 0;
    offWarnedRef.current = false;
    actualSigRef.current = "";
    setActual(null);
    setPickerOpen(false);
    logEvent(`mic at take start (${mode}): requested ${ext ? `${ext.name} id=${ext.id} type=${ext.type} channels=${ext.channels.join("/")}` : "none (system routing, phone mic)"}`);
  }

  function stopTick() {
    if (tick.current) clearInterval(tick.current);
    tick.current = null;
    if (meter.current) clearInterval(meter.current);
    meter.current = null;
    meterNative.current?.();
    meterNative.current = null;
  }

  /** One level reading into the current bucket. */
  function sampleLevel() {
    if (pausedRef.current || rollingRef.current) return;
    let st;
    try {
      st = recorder.getStatus();
    } catch {
      return;
    }
    if (!st.isRecording || typeof st.metering !== "number") return;
    checkRoute();
    // A new recorder's first read is 0 by definition: take it and drop it.
    // Each segment is a new recorder; a single take is one for its length.
    // Reads keep coming back 0 for a few hundred ms after that while the
    // recorder starts delivering audio (the Settings probe shows it), so the
    // first 600 ms are dropped too, or every segment boundary would read as a
    // moment of silence.
    const recId = liveOn.current || chunkedRef.current ? segArmedAtRef.current : startMsRef.current;
    if (primedForRef.current !== recId) {
      primedForRef.current = recId;
      primedAtRef.current = monotonicMs();
      return;
    }
    if (monotonicMs() - primedAtRef.current < 600) return;
    const db = st.metering;
    const amp = db <= -159 ? 0 : Math.pow(10, db / 20);
    const b = Math.floor(activeMs() / BUCKET_MS);
    const cur = samplesRef.current.get(b) ?? { sum: 0, n: 0, zero: 0 };
    cur.sum += amp;
    cur.n += 1;
    if (amp === 0) cur.zero += 1;
    samplesRef.current.set(b, cur);
    nowRef.current = { level: dbLevel(db - PEAK_OVER_RMS_DB), at: monotonicMs() };
    const r = recentRef.current;
    r.push({ ...nowRef.current, db });
    if (r.length > 90) r.splice(0, r.length - 90);
  }

  /**
   * Reads a closed chunk's saved file and files its loudness under the take's
   * 30 s buckets. Runs inside the roll, so with the screen off too, and
   * shows what was actually written — a chunk that came out empty reads as
   * silence here even if the live meter looked fine. Not awaited: the roll
   * must not wait on it, and a result arriving after the take ended (or
   * after a newer take began) is dropped.
   */
  function measureChunk(uri: string, index: number) {
    const start = segStartRef.current.get(index);
    if (start == null) return;
    const take = takeStartRef.current;
    measureAudio(uri, 1000, (why) => logEvent(`seg${index} level not measured: ${why}`)).then((m) => {
      if (!m || takeStartRef.current !== take) return;
      m.ms.forEach((ms, k) => {
        const len = k === m.ms.length - 1 && m.lastMs ? m.lastMs : m.windowMs;
        const b = Math.floor((start + k * m.windowMs + len / 2) / BUCKET_MS);
        const cur = fileLvRef.current.get(b) ?? { sum: 0, n: 0, zero: 0 };
        cur.sum += ms;
        cur.n += 1;
        // Below -90 dBFS: a decoded AAC silence is not exactly 0 (about
        // -100 dB of codec residue), and no real room is anywhere near it.
        if (ms < 1e-9) cur.zero += 1;
        fileLvRef.current.set(b, cur);
      });
    });
  }

  /** The take so far, one entry per 30 s of active time. */
  function buildBuckets(): Bucket[] {
    const ms = activeMs();
    const n = Math.floor(ms / BUCKET_MS) + 1;
    const out: Bucket[] = [];
    for (let i = 0; i < n; i++) {
      const from = i * BUCKET_MS, to = Math.min(ms, from + BUCKET_MS);
      const sm = samplesRef.current.get(i);
      const fl = fileLvRef.current.get(i);
      const cut = cutsRef.current.some((c) => c.from < to && (c.to ?? ms) > from);
      const phoneMic = offMicRef.current.some((c) => c.from < to && (c.to ?? ms) > from);
      // What the file holds beats what the meter saw live: it is the audio
      // that will be kept. Its level is RMS, the same measure as the waveform
      // on the recording's page, so the two agree.
      if (fl && fl.n) {
        out.push({ level: dbLevel(10 * Math.log10(fl.sum / fl.n || 1e-10)), cut, dead: fl.n >= 4 && fl.zero === fl.n, phoneMic });
        continue;
      }
      out.push({
        // Averaged as amplitude, not as dB, so one silent read does not
        // drag a stretch of speech down to nothing.
        level: sm && sm.n ? dbLevel(20 * Math.log10(sm.sum / sm.n || 1e-8) - PEAK_OVER_RMS_DB) : null,
        cut,
        dead: !!sm && sm.n >= 4 && sm.zero === sm.n,
        phoneMic,
      });
    }
    return out;
  }

  // Stable, so the strip's own 250 ms poll is not restarted every render.
  const readNow = useCallback((): NowLevel => {
    const fresh = monotonicMs() - nowRef.current.at < 1500;
    return { level: fresh ? nowRef.current.level : null, cut: cutNowRef.current, recent: recentRef.current, at: monotonicMs() };
  }, []);

  function startTick() {
    stopTick();
    meter.current = setInterval(sampleLevel, METER_MS);
    // Once a second from native, which still runs with the screen off.
    // sampleLevel reads only refs, so the closure captured here stays right.
    meterNative.current = meterTick(1000, sampleLevel);
    tick.current = setInterval(() => {
      // The take's own clock, not a JS counter, so the timer stays correct
      // when the JS engine was suspended; and not the recorder's duration,
      // which follows the wall clock and jumps with a clock correction.
      const secs = Math.floor(activeMs() / 1000);
      elapsedRef.current = secs;
      setElapsed(secs);
      // Enforce the cap for both modes. In normal mode the native forDuration
      // cap normally fires first; this catches live mode and is a foreground
      // fallback. stop() routes to stopLive() when a live session is active.
      // stopRef, not stop: this interval's body keeps the closure of the
      // render that started it, and stop() reads state — folder, language,
      // privacy, tags, note, the speaker names — for everything it saves. The
      // screen invites editing those during a take, and in live and chunked
      // mode this tick is what enforces the cap, so the saved recording was
      // getting the values as they stood when Start was tapped.
      if (secs >= durationRef.current * 3600) stopRef.current();
    }, 1000);
  }

  useEffect(() => {
    shareOkRef.current = !isPrivate && !alwaysPrivate(folder);
    if (!shareOkRef.current) closeLiveShare("the take is now private");
  }, [isPrivate, folder]);

  // A single file's limit is the recorder's own timer, which runs without
  // an activity. It cannot be moved while recording, so a changed limit
  // pauses and resumes the same file with a new one: a gap of milliseconds.
  useEffect(() => {
    if (!recordingRef.current || liveOn.current || chunkedRef.current) return;
    if (pausedRef.current) return; // resume() arms it from the new limit
    const left = Math.round(durationRef.current * 3600 - activeMs() / 1000);
    if (left <= 0) {
      stop();
      return;
    }
    try {
      recorder.pause();
      recorder.record({ forDuration: left });
      logEvent(`cap changed to ${durationRef.current}h mid-take`);
    } catch (e: any) {
      logEvent(`cap change not applied to the recorder: ${String(e?.message ?? e)}`);
    }
  }, [durationH]);

  // The marker is what a crash leaves to recover from, so it follows edits
  // made mid-take instead of keeping the values from the start.
  useEffect(() => {
    if (isRecording) writeMarker();
  }, [isRecording, note, isPrivate, tags, folder, names, language]);

  // Your own name in a speaker slot answers "are you in it": yes. An empty
  // or other-names-only list leaves it open — "not me" is answered on the
  // recording's review card, where it is a deliberate choice.
  const takeStartRef = useRef<string | null>(null);

  function meFromSlots(): "yes" | undefined {
    const me = (settings.ownerName || "").trim().toLowerCase();
    return me && resolveSpeakers().some((x) => x.trim().toLowerCase() === me) ? "yes" : undefined;
  }

  function resolveSpeakers(): string[] {
    return names.map((n, i) => (n && n.trim() ? n.trim() : `Speaker ${i + 1}`));
  }

  // Prompts to set Unrestricted battery so recording survives screen-off.
  // Returns true to proceed with recording, false if the user went to settings.
  async function batteryGate(): Promise<boolean> {
    if (!(await isBatteryOptimized())) return true;
    if (await isBatteryPromptSnoozed()) return true;
    return new Promise((resolve) => {
      Alert.alert(
        "Record with the screen off?",
        "Android may stop the recording when the screen locks. Set Mixtape to “Unrestricted” battery so it keeps recording in the background.",
        [
          {
            text: "Snooze 2 weeks",
            onPress: async () => {
              await snoozeBatteryPrompt();
              resolve(true);
            },
          },
          {
            text: "Record anyway",
            style: "cancel",
            onPress: () => resolve(true),
          },
          {
            text: "Set Unrestricted",
            onPress: async () => {
              await openUnrestrictedSettings();
              resolve(false);
            },
          },
        ],
        { cancelable: false }
      );
    });
  }

  /** A take without the microphone records nothing while the timer counts
   *  up; a segmented one retried every few seconds and ended "No audio
   *  captured." Refused up front instead. Unknown (old build) proceeds. */
  async function micAllowed(): Promise<boolean> {
    try {
      let perm = await AudioModule.getRecordingPermissionsAsync();
      if (!perm.granted && perm.canAskAgain) perm = await AudioModule.requestRecordingPermissionsAsync();
      if (perm.granted) return true;
    } catch {
      return true;
    }
    logEvent("start refused: no microphone permission");
    setStatus("Not recording: Mixtape is not allowed to use the microphone. Allow it under Android Settings > Apps > Mixtape > Permissions, then tap Start again.");
    return false;
  }

  async function start() {
    // isRecording is what hides the Start button, and it is set last, after
    // three awaits (permission, battery, settings). Two taps in that window
    // both ran: the second bumped the take sequence, failed on
    // prepareToRecordAsync ("already prepared"), and its catch then ran
    // endTake() against the take that was physically recording — releasing
    // the service, the wakelock and keep-awake, and clearing
    // recordingRef.current so Stop & save did nothing at all. The audio was
    // unreachable except by killing the app.
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      await startInner();
    } finally {
      startingRef.current = false;
    }
  }
  async function startInner() {
    if (!(await micAllowed())) return;
    setWarning("");
    if (!(await batteryGate())) {
      setStatus("Set Mixtape to Unrestricted, then tap Start again.");
      return;
    }
    const s = await getSettings();
    setSettings(s);
    if (liveMode) {
      if (!s.assemblyAiKey) {
        Alert.alert("Live needs an AssemblyAI key (Settings).");
        return;
      }
      return startLive();
    }
    // Chunked recording needs the cloud to stitch the pieces back together.
    // Offline, keep the single-file path: one continuous file is still the most
    // robust thing available when nothing can merge it afterwards.
    // Chunking costs the whole take when the activity is backgrounded: the
    // roll is a JS timer, RN suspends those, the native cap stops the recorder
    // and nothing restarts it. One file has no JS in its critical path.
    if (isFirebaseConfigured && isSignedIn() && !s.singleFileRecording) {
      return startChunked();
    }

    try {
      setStatus("");
      setElapsed(0);
      elapsedRef.current = 0;
    silenceWarnedRef.current = false;
    micFallbackWarnedRef.current = false;
    takeGenRef.current += 1;
    startPlaceCapture();
      // Re-assert the recording mode: the global mode may have been changed
      // since mount, and without shouldPlayInBackground the recorder pauses
      // on screen-off.
      await beginTake();
      await armSingle();
    } catch (e: any) {
      // The recorder may already be capturing: record() is near the top of
      // armSingle and the keep-awake, wakelock and marker calls after it can
      // all reject. Leaving it running meant audio going to a cache file with
      // no marker and no library entry, and prepareToRecordAsync throwing for
      // every later attempt until the app was restarted.
      await stopRecorder().catch(() => {});
      recordingRef.current = false;
      endTake();
      Alert.alert("Could not start", String(e?.message ?? e));
    }
  }

  /** One continuous file. Runs after beginTake(); throws to its caller. */
  async function armSingle() {
      await recorder.prepareToRecordAsync();
      preferExternalMic();
      // The recorder's own timer is the limit: it stops the file properly
      // even with no activity, which a stop from JS cannot. A limit changed
      // mid-take re-arms it (see the durationH effect).
      recorder.record({ forDuration: Math.round(durationH * 3600) });
      recordingRef.current = true;
      resetTakeState("single");
      await activateKeepAwakeAsync();
      acquireWakelock();
      liveSizeRef.current = 0;
      liveStuckRef.current = 0;
      liveWarnedRef.current = false;
      armLiveness();
      logEvent(`start normal: recording, cap=${durationH}h`);
      await writeMarker();
      refreshMic();
      setTimeout(probeRoutedMic, 3000);
      markRecording(true);
      setPaused(false);
      startTick();
      warnIfLowSpace(durationH);
  }

  // ----- live (segmented) mode -----
  async function startLive() {
    setStatus("");
    setElapsed(0);
    elapsedRef.current = 0;
    silenceWarnedRef.current = false;
    micFallbackWarnedRef.current = false;
    takeGenRef.current += 1;
    startPlaceCapture();
    // Same re-assert as start(): keeps segments recording with the screen off.
    // Live needs its segments, so unlike a chunked take it cannot fall back to
    // one file when the app's own service is refused; it can only say so,
    // because every segment after the screen goes off would then be silent.
    try {
      if (!(await beginTake())) {
        setWarning("Keep the screen on: Android refused this app's microphone service, so live recording stops capturing sound once the screen locks.");
      }
    } catch {}
    await FileSystem.makeDirectoryAsync(SEGMENT_DIR, { intermediates: true }).catch(() => {});
    setLiveText("");
    setDiarUtt([]);
    setDiarMap(undefined);
    setDiarPasses(0);
    setDiarCost(0);
    diarUploadedRef.current = 0;
    diarDelayRef.current = 30000;
    segUris.current = [];
    segTextRef.current = [];
    recIdRef.current = String(new Date().getTime());
    resetTakeState("live");
    segMsRef.current = SEGMENT_MS;
    liveShareId.current = null;
    liveOn.current = true;
    // Not allowed to abort the take: there is no catch around this function,
    // and a rejection here used to leave liveOn set with nothing recording.
    await activateKeepAwakeAsync().catch(() => {});
    acquireWakelock();
    markRecording(true);
    setPaused(false);
    startTick();
    writeMarker();
    warnIfLowSpace(durationH);
    // The microphone opens now, before the optional work below. It used to
    // open last, after creating the live link — a network round trip with no
    // timeout — so on a slow connection the screen said Recording and the
    // clock ran while nothing was captured, and that time was still counted
    // in the saved duration. The link is only needed once there is text to
    // show, which is a whole segment away.
    recordSegment();

    diarOnRef.current = false;
    if (diarizeOn) {
      if (isFirebaseConfigured && isSignedIn()) {
        diarOnRef.current = true;
        scheduleDiarization();
      } else {
        setStatus("Live diarization needs cloud sign-in — showing plain text only.");
      }
    }

    setLiveUrl("");
    // A private take never gets a public live link.
    if (shareLive && !isPrivate && !alwaysPrivate(folder) && isFirebaseConfigured && isSignedIn()) {
      try {
        const { shareId, url } = await createLiveShare({
          base: "Live recording…",
          speakers: resolveSpeakers(),
          language,
        });
        liveShareId.current = shareId;
        setLiveUrl(url);
        markerRef.current();
        // Made private while the link was being created.
        if (!shareOkRef.current) closeLiveShare("the take is now private");
      } catch {
        setStatus("Couldn't create live link; recording anyway.");
      }
    }
  }

  /** One attempt at starting the next segment. Throws if it will not start. */
  async function armSegment(useExternal: boolean, abort?: () => boolean) {
    await recorder.prepareToRecordAsync();
    // prepare is async: a stop or pause during it means this segment must
    // never start, rather than start and be cleaned up afterwards.
    if (abort?.()) throw new Error("segment cancelled");
    // The phone-mic fallback must also let go of a Bluetooth call route, or
    // it would still be routed to the headset that just failed.
    if (useExternal) preferExternalMic();
    else stopCallMic();
    // Native backstop: if the JS roll timer is suspended (screen off / Doze)
    // the segment stops itself instead of recording forever. Set above
    // SEGMENT_MS so the normal JS roll always wins and this only fires on a
    // freeze — the same durability the normal-mode forDuration cap gives.
    recorder.record({
      forDuration: Math.round(segMsRef.current / 1000) + 10,
    });
  }

  function recordSegment() {
    const index = segUris.current.length;
    const gen = takeGenRef.current;
    const stale = () =>
      gen !== takeGenRef.current ||
      pausedRef.current ||
      (!liveOn.current && !chunkedRef.current);
    (async () => {
      if (stale()) return;
      let started = false;
      let armedOn = "none";
      try {
        // Falling back to the phone's own mic when the dongle will not arm.
        // The trigger is an exception, not a level reading — the level is not
        // trustworthy here, a thrown error is. A 42-minute take once produced
        // 3 minutes because this failed silently for 39 of them.
        for (const useExternal of extRef.current ? [true, false] : [false]) {
          try {
            await armSegment(useExternal, stale);
            segLiveRef.current = true;
            // prepare/record are async: the take may have ended meanwhile.
            if (stale()) {
              segLiveRef.current = false;
              try {
                await stopRecorder();
              } catch {}
              return;
            }
            started = true;
            armedOn = useExternal ? extRef.current?.name ?? "external" : "builtin";
            if (!useExternal && extRef.current) {
              logEvent(`seg${index} armed on the built-in mic; the dongle would not`);
              if (!micFallbackWarnedRef.current) {
                micFallbackWarnedRef.current = true;
                setWarning("The external microphone stopped working: the rest of this take uses the phone's own mic.");
                notify(
                  "Switched to the phone mic",
                  "The external microphone stopped working, so the rest of this recording uses the phone's own mic."
                ).catch(() => {});
              }
            }
            break;
          } catch (e: any) {
            logEvent(
              `seg${index} ${useExternal ? "external" : "builtin"} arm failed: ${String(e?.message ?? e)}`
            );
            // A record() that threw leaves the recorder prepared, and the
            // next prepare then throws "already prepared": the fallback to
            // the built-in mic never ran. Reset it first.
            try {
              await stopRecorder();
            } catch {}
            segLiveRef.current = false;
            if (stale()) return;
          }
        }
        if (!started) {
          // Nothing is being captured and the roll below will keep trying, but
          // silence here is how 39 minutes went missing without a word.
          if (!micFallbackWarnedRef.current) {
            micFallbackWarnedRef.current = true;
            setWarning("Nothing is being recorded: the recorder could not start a new segment. Stop and restart the recording.");
            notify(
              "Recording has stopped capturing",
              "The recorder could not start a new segment. Stop and restart the recording."
            ).catch(() => {});
          }
        }
        // Records what each segment started on. The level is logged beside it
        // but is not acted on: see the note by SEG_SETTLE_MS.
        setTimeout(() => {
          try {
            const lvl = recorder.getStatus().metering;
            const shown = typeof lvl === "number" ? lvl.toFixed(1) : "n/a";
            logEvent(
              `seg${index} level=${shown} input=${armedOn}`
            );
          } catch {}
          if (index === 0 && started) probeRoutedMic();
        }, SEG_PROBE_MS);
      } catch {}
      if (stale()) return;
      segArmedAtRef.current = monotonicMs();
      segStartRef.current.set(index, activeMs());
      const token = ++segTokenRef.current;
      // Native tick first: it fires with the app backgrounded, which the JS
      // timer does not. The setTimeout stays only as the path for a build that
      // predates the native function — never both, or a boundary rolls twice.
      // Nothing armed: try again soon, not a whole chunk later.
      const delay = segLiveRef.current ? segMsRef.current : ARM_RETRY_MS;
      if (!scheduleSegment(delay, token)) {
        segTimer.current = setTimeout(() => rollSegment(false), delay);
      }
    })();
  }

  function rollSegment(isFinal: boolean): Promise<void> {
    const next = rollQueueRef.current
      .catch(() => {})
      .then(() => doRollSegment(isFinal));
    rollQueueRef.current = next.catch(() => {});
    return next;
  }

  async function doRollSegment(isFinal: boolean) {
    rollingRef.current = true;
    segTokenRef.current += 1; // the tick this roll answers is now spent
    cancelSegment();
    if (segTimer.current) {
      clearTimeout(segTimer.current);
      segTimer.current = null;
    }
    let uri: string | null = null;
    // Nothing to close when the last arm failed or an earlier roll already
    // closed it: stopping an idle recorder hands back its previous file.
    if (segLiveRef.current) {
      segLiveRef.current = false;
      try {
        await stopRecorder();
        uri = recorder.uri ?? null;
      } catch (e: any) {
        // MediaRecorder.stop() throws when the segment holds no usable audio.
        logEvent(`seg${segUris.current.length} stop failed, segment lost: ${String(e?.message ?? e)}`);
      }
    }

    let dest: string | null = null;
    if (uri) {
      // Out of the cache the moment it is closed: Android clears the cache
      // when storage runs low, and until the merge lands this is the only
      // copy. A move, so the recorder's own file does not linger either.
      dest = `${SEGMENT_DIR}seg_${recIdRef.current}_${segUris.current.length}.m4a`;
      try {
        await FileSystem.moveAsync({ from: uri, to: dest });
        segUris.current.push(dest);
        measureChunk(dest, segUris.current.length - 1);
        await markerRef.current();
      } catch (e: any) {
        logEvent(`seg${segUris.current.length} not kept, the take has a gap here: ${String(e?.message ?? e)}`);
        lostSegRef.current += 1;
        dest = null;
      }
    }

    // The duration cap in startTick() lives in a setInterval, so it stops
    // firing the moment the screen locks and the JS engine suspends. Normal
    // mode survives that on the native forDuration cap; chunked mode had
    // nothing, which is how a take ran for 51 hours. This boundary is driven
    // by the native recorder finishing, so it still runs with the screen off —
    // and it reads the take's clock, because elapsedRef goes stale for exactly the
    // same reason the interval does.
    const capMs = durationRef.current * 3600 * 1000;
    const ranMs = monotonicMs() - startMsRef.current - pausedMsRef.current;
    const capReached = !isFinal && ranMs >= capMs;

    // Start the next segment immediately — unless we're rolling *because* of a
    // pause, in which case the chain resumes on the Resume tap.
    if (
      !isFinal &&
      !capReached &&
      (liveOn.current || chunkedRef.current) &&
      !pausedRef.current
    ) {
      recordSegment();
    }
    rollingRef.current = false;
    // The device keeps its own copy regardless; this is what makes a running
    // take readable remotely. Passes settings so it respects the cellular
    // preference, and flushLog serialises overlapping calls itself.
    flushLog(settings).catch(() => {});

    if (dest && liveOn.current) {
      const job = transcribeClipText(dest, language, settings)
        .then((txt) => {
          if (!txt.trim()) return;
          segTextRef.current = [...segTextRef.current, txt.trim()];
          const joined = segTextRef.current.join(" ");
          setLiveText(joined);
          pushLive({ liveText: joined, durationSeconds: elapsedRef.current });
        })
        .catch(() => {});
      // Wait for the last segment before saving, but not forever: until the
      // save finishes, the take holds the service and the wakelock.
      if (isFinal) await Promise.race([job, sleep(FINAL_TEXT_TIMEOUT_MS)]);
    }

    if (capReached) {
      logEvent(`chunked cap ${durationRef.current}h reached → stopping`);
      // Not awaited: stop() queues its final roll behind this one, so
      // awaiting it here waited on itself and the take was never saved.
      void stop();
    }
  }

  // ----- live diarization (Option A: exponential-backoff full re-diarization) -----
  function scheduleDiarization() {
    if (diarTimer.current) clearTimeout(diarTimer.current);
    diarTimer.current = setTimeout(async () => {
      await runDiarizationPass();
      if (diarOnRef.current && liveOn.current) {
        // widen the interval each time so cost stays bounded on long recordings.
        diarDelayRef.current = Math.min(diarDelayRef.current * 2, 1800000);
        scheduleDiarization();
      }
    }, diarDelayRef.current);
  }

  async function runDiarizationPass() {
    if (diarBusyRef.current || !liveOn.current) return;
    const n = segUris.current.length;
    if (n < 2) return; // need a couple segments before diarization is meaningful
    diarBusyRef.current = true;
    setDiarBusy(true);
    try {
      const id = recIdRef.current;
      for (let i = diarUploadedRef.current; i < n; i++) {
        await uploadToPath(segUris.current[i], liveSegmentPath(id, i));
      }
      diarUploadedRef.current = n;
      const remote = Array.from({ length: n }, (_, i) => liveSegmentPath(id, i));
      await mergeAudioSegments(remote, liveMergedPath(id));
      const url = await downloadUrlForPath(liveMergedPath(id));
      const { utterances, audioDurationSec } = await diarizeFromUrl(
        url,
        language,
        settings,
        resolveSpeakers().length
      );
      logEvent(`diar pass segs=${n} utt=${utterances.length} dur=${audioDurationSec}`);
      if (liveOn.current && utterances.length) {
        // Map AAI's A/B labels to the right names from what people actually say.
        const speakerMap = await inferSpeakerMap(
          utterances,
          resolveSpeakers(),
          settings
        );
        setDiarUtt(utterances);
        setDiarMap(speakerMap);
        setDiarPasses((p) => p + 1);
        setDiarCost((c) => c + (audioDurationSec / 3600) * AAI_RATE_PER_HOUR);
        pushLive({
          utterances,
          speakers: resolveSpeakers(),
          speakerMap: speakerMap ?? null,
          durationSeconds: elapsedRef.current,
        });
      }
    } catch (e: any) {
      logEvent(`diar pass ERROR ${String(e?.message ?? e)}`);
    } finally {
      diarBusyRef.current = false;
      setDiarBusy(false);
    }
  }

  function stopDiarization() {
    diarOnRef.current = false;
    if (diarTimer.current) {
      clearTimeout(diarTimer.current);
      diarTimer.current = null;
    }
  }

  async function copyLiveTranscript() {
    const text = diarUtt.length
      ? renderTranscript(diarUtt, resolveSpeakers(), diarMap)
      : liveText;
    if (!text.trim()) return;
    await Clipboard.setStringAsync(text);
    setStatus("Live transcript copied.");
  }

  async function runLivePrompt() {
    if (!settings.anthropicKey) {
      Alert.alert("Add your Anthropic key in Settings first");
      return;
    }
    if (!liveText.trim()) return;
    setLiveAsking(true);
    try {
      setLiveAnswer(await summarize(liveText, livePrompt, settings));
    } catch (e: any) {
      Alert.alert("Failed", String(e?.message ?? e));
    }
    setLiveAsking(false);
  }

  function pause() {
    if (liveOn.current || chunkedRef.current) return pauseSegments();
    stopTick();
    try {
      recorder.pause();
      // expo-audio's forDuration timer keeps running through a pause and
      // stops the file when it fires, ending the take mid-pause. Any record()
      // call cancels that timer; with no forDuration it arms none. It resumes
      // the recorder too, so pause again at once: a few milliseconds of the
      // pause are in the file. resume() arms the timer for the time left.
      recorder.record();
      recorder.pause();
    } catch {}
    // The liveness check skips a paused file instead of calling it stalled,
    // and the limit and the saved length leave the pause out.
    pausedRef.current = true;
    pauseStartRef.current = monotonicMs();
    setPaused(true);
  }

  /**
   * A segmented take can't just pause the recorder: the chunk currently being
   * recorded would sit unfinished and its audio would be lost. Roll it as a
   * normal chunk instead (so live mode still transcribes it), and hold the
   * chain until Resume.
   */
  async function pauseSegments() {
    pausedRef.current = true;
    takeGenRef.current += 1;
    pauseStartRef.current = monotonicMs();
    setPaused(true);
    stopTick();
    await rollSegment(false);
  }

  // Resume goes through the roll queue, so exactly one thing starts the next
  // segment.
  //
  // pauseSegments flips the button to "Resume" at once but then awaits
  // rollSegment, which stops the recorder and moves a chunk file — a second
  // or more for a three-minute chunk. A tap inside that window used to arm a
  // second chain: this function called recordSegment(), and the still-running
  // doRollSegment saw pausedRef cleared and called it too. The second
  // prepareToRecordAsync threw "already prepared", and its error path stopped
  // the segment the other chain had just started, so that chunk was never
  // moved into the segment dir and was lost — and the retry then reported
  // "the external microphone stopped working", which had not happened.
  //
  // Clearing the pause only while a roll is in flight does not fix it: the
  // roll's tail tests pausedRef before it clears rollingRef, so a tap landing
  // between those two lines leaves both sides declining to start and the take
  // silently stops. Instead pausedRef stays true until the roll has finished,
  // which keeps the tail out of it, and the work is queued behind the roll so
  // that this is the only starter.
  function resumeSegments() {
    pausedMsRef.current += monotonicMs() - pauseStartRef.current;
    setPaused(false);
    startTick();
    const next = rollQueueRef.current
      .catch(() => {})
      .then(() => {
        // Paused again, or stopped, while this waited.
        if (!pausedRef.current || !(liveOn.current || chunkedRef.current)) return;
        takeGenRef.current += 1;
        pausedRef.current = false;
        recordSegment();
      });
    rollQueueRef.current = next.catch(() => {});
  }

  function resume() {
    if (liveOn.current || chunkedRef.current) return resumeSegments();
    if (pausedRef.current) {
      pausedMsRef.current += monotonicMs() - pauseStartRef.current;
      pausedRef.current = false;
    }
    try {
      // Re-arm the recorder's timer for the time that's left, so the limit
      // still holds after a pause/resume.
      const left = Math.round(durationRef.current * 3600 - activeMs() / 1000);
      recorder.record({ forDuration: Math.max(1, left) });
    } catch {}
    setPaused(false);
    startTick();
  }

  /**
   * Discarding throws away however long you've been recording, and one stray
   * tap used to do it with no way back, so it asks first. The audio itself
   * survives in the cache either way — Settings ▸ Developer can import it back
   * until Android reclaims the space.
   */
  function cancel() {
    Alert.alert(
      "Discard this recording?",
      `${fmt(elapsedRef.current)} recorded. It won't be saved to your library.`,
      [
        { text: "Keep recording", style: "cancel" },
        { text: "Discard", style: "destructive", onPress: () => discard() },
      ]
    );
  }

  async function discard() {
    // A discarded take must not come back as an "interrupted" one on the
    // next launch: nothing may rewrite the marker from here on (a roll in
    // flight, a late place fix), and it is cleared again once all is stopped.
    takeStartRef.current = null;
    placeGenRef.current += 1;
    const cleared = clearPending();
    recordingRef.current = false;
    takeGenRef.current += 1;
    // Every path that ends or suspends a take must kill the native tick too,
    // or it fires later and rolls a segment on a recorder that is not running.
    cancelSegment();
    if (chunkedRef.current) {
      chunkedRef.current = false;
      if (segTimer.current) {
        clearTimeout(segTimer.current);
        segTimer.current = null;
      }
    }
    if (liveOn.current) {
      liveOn.current = false;
      stopDiarization();
      if (segTimer.current) {
        clearTimeout(segTimer.current);
        segTimer.current = null;
      }
      closeLiveShare("the take was discarded");
    }
    stopTick();
    segLiveRef.current = false;
    pausedRef.current = false;
    try {
      await stopRecorder();
    } catch {}
    await cleared;
    await rollQueueRef.current.catch(() => {});
    await clearPending();
    endTake();
    setIsRecording(false);
    setPaused(false);
    setLiveText("");
    setDiarUtt([]);
    setLiveAnswer("");
    setLiveUrl("");
    setStatus("Recording discarded.");
  }

  async function stop() {
    cancelSegment();
    if (liveOn.current) return stopLive();
    if (chunkedRef.current) return stopChunked();
    if (!recordingRef.current) return; // already stopping/stopped (idempotent)
    recordingRef.current = false;
    orphanFinish = null;
    const seq = takeSeqRef.current;
    takeGenRef.current += 1;
    placeGenRef.current += 1;
    stopTick();
    // The take's own clock, pauses left out: elapsedRef is stale whenever the
    // JS tick was suspended, and the recorder's duration follows the wall
    // clock. A finish delivered late (JS suspended) is held to the limit.
    const ranMs = activeMs();
    const seconds = Math.min(Math.floor(ranMs / 1000), Math.round(durationRef.current * 3600));
    setPaused(false);
    pausedRef.current = false;
    let stopError = "";
    try {
      await stopRecorder();
    } catch (e: any) {
      stopError = String(e?.message ?? e);
    }
    setIsRecording(false);
    updateTakeService("Saving the recording…");
    // The save clears the marker; nothing may write it again after this.
    const startedAt = takeStartRef.current;
    takeStartRef.current = null;
    const uri = recorder.uri;
    logEvent(`stop normal: dur=${seconds}s uri=${!!uri}${stopError ? ` stop failed: ${stopError}` : ""}`);
    if (!uri) {
      setStatus("No audio captured.");
      if (startedAt) await clearPending(startedAt);
      endTake(seq);
      return;
    }
    if (ranMs < MIN_TAKE_MS && (await audioBytes([uri])) < MAX_SHORT_TAKE_BYTES) {
      logEvent(`take under ${MIN_TAKE_MS} ms (${Math.round(ranMs)} ms), not kept`);
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      if (startedAt) await clearPending(startedAt);
      setStatus("Too short to keep (under 1.5 seconds): not saved.");
      endTake(seq);
      return;
    }
    // A stop that threw may have left the file without its index.
    let damaged = false;
    if (stopError) {
      try {
        const info = await FileSystem.getInfoAsync(uri);
        damaged = !(await isPlayable(uri, info.exists ? info.size ?? 0 : 0));
      } catch {}
    }
    setStatus("Saving…");
    try {
      const rec = await processStop({
        // The take's id and time are its start, the same value an
        // interrupted-take save would use, so the two can never both exist.
        recordedAt: startedAt ?? undefined,
        cacheUri: uri,
        durationSeconds: seconds,
        plannedDurationHours: durationRef.current,
        speakers: resolveSpeakers(),
        folder,
        language,
        settings,
        private: isPrivate,
        tags,
        place: placeRef.current,
        note,
        inputName: takeInputRef.current,
        meIncluded: meFromSlots(),
        damaged,
      });
      setStatus(
        `Saved: ${rec.base}\nTranscript: ${rec.transcriptStatus} · Upload: ${rec.uploadStatus}`
      );
      setLastRec(rec);
      setSpeakerHist(await getSpeakerHistory());
    } catch (e: any) {
      setStatus("Failed: " + friendlyError(e));
    } finally {
      endTake(seq);
    }
  }

  /**
   * A normal take, written as SAFETY_CHUNK_MS pieces. Each finished chunk is a
   * complete file on disk, so losing power mid-recording costs the current
   * chunk instead of everything. Stop stitches them back into one file.
   */
  async function startChunked() {
    try {
      setStatus("");
      setElapsed(0);
      elapsedRef.current = 0;
    silenceWarnedRef.current = false;
    micFallbackWarnedRef.current = false;
    takeGenRef.current += 1;
    startPlaceCapture();
      // Chunking restarts the recorder every few minutes, and in the
      // background that restart is only allowed while the app's own
      // microphone service is held. Without it every chunk after the screen
      // goes off is a well-formed, entirely silent file: a three-hour take
      // came back as its first three minutes, with the clock and the
      // notification saying all was well. One continuous file never restarts,
      // so it is safe without the service — record that instead.
      if (!(await beginTake())) {
        logEvent("start chunked: take service refused, recording one file instead");
        await armSingle();
        return;
      }
      await FileSystem.makeDirectoryAsync(SEGMENT_DIR, { intermediates: true }).catch(() => {});
      segUris.current = [];
      segTextRef.current = [];
      recIdRef.current = String(new Date().getTime());
      resetTakeState("chunked");
      segMsRef.current = SAFETY_CHUNK_MS;
      chunkedRef.current = true;
      await activateKeepAwakeAsync();
      acquireWakelock();
      logEvent(
        `start chunked: cap=${durationH}h chunk=${SAFETY_CHUNK_MS / 1000}s`
      );
      refreshMic();
      setTimeout(probeRoutedMic, 3000);
      markRecording(true);
      setPaused(false);
      startTick();
      writeMarker();
      warnIfLowSpace(durationH);
      recordSegment();
    } catch (e: any) {
      // As in start(): armSingle may have left the recorder capturing.
      await stopRecorder().catch(() => {});
      chunkedRef.current = false;
      recordingRef.current = false;
      endTake();
      Alert.alert("Could not start", String(e?.message ?? e));
    }
  }

  /** A segmented take under MIN_TAKE_MS: its segments are deleted, not
   *  saved. True when it was dropped (the caller returns). */
  async function droppedShortTake(ranMs: number, startedAt: string | null, seq: number): Promise<boolean> {
    if (ranMs >= MIN_TAKE_MS || segUris.current.length > 1 || (await audioBytes(segUris.current)) >= MAX_SHORT_TAKE_BYTES) return false;
    logEvent(`take under ${MIN_TAKE_MS} ms (${Math.round(ranMs)} ms), not kept`);
    for (const u of segUris.current) await FileSystem.deleteAsync(u, { idempotent: true }).catch(() => {});
    segUris.current = [];
    await clearPending(startedAt ?? undefined);
    setStatus("Too short to keep (under 1.5 seconds): not saved.");
    endTake(seq);
    return true;
  }

  async function stopChunked() {
    if (!chunkedRef.current) return; // idempotent
    chunkedRef.current = false;
    orphanFinish = null;
    const seq = takeSeqRef.current;
    takeGenRef.current += 1;
    placeGenRef.current += 1;
    cancelSegment();
    stopTick();
    // elapsedRef only moves while the JS tick runs, which it does not with
    // the screen off.
    const ranMs = activeMs();
    const seconds = Math.floor(ranMs / 1000);
    pausedRef.current = false;
    setPaused(false);
    setStatus("Finishing last chunk…");
    await rollSegment(true);
    // The final roll wrote the marker its last time; the save clears it.
    const startedAt = takeStartRef.current;
    takeStartRef.current = null;
    setIsRecording(false);
    updateTakeService("Saving the recording…");
    logEvent(`stop chunked: chunks=${segUris.current.length} dur=${seconds}s`);
    if (await droppedShortTake(ranMs, startedAt, seq)) return;
    if (segUris.current.length === 0) {
      setStatus("No audio captured.");
      await clearPending(startedAt ?? undefined);
      endTake(seq);
      return;
    }
    setStatus("Joining chunks & saving…");
    try {
      const rec = await processStopLive({
        recordedAt: startedAt ?? undefined,
        segmentUris: segUris.current,
        lostSegments: lostSegRef.current,
        liveText: "",
        durationSeconds: seconds,
        speakers: resolveSpeakers(),
        folder,
        language,
        settings,
        private: isPrivate,
        tags,
        place: placeRef.current,
        note,
        inputName: takeInputRef.current,
        meIncluded: meFromSlots(),
        transcribeAfterMerge: true,
        provisionalTopic: "untitled",
      });
      setLastRec(rec);
      setStatus(
        rec.mergePending
          ? `Saved: ${rec.base}
${rec.mergeError?.kind === "waiting" ? rec.mergeError.reason : "Still joining the audio — it finishes on the next launch."}`
          : `Saved: ${rec.base}
Transcript: ${rec.transcriptStatus} · Upload: ${rec.uploadStatus}`
      );
      setSpeakerHist(await getSpeakerHistory());
    } catch (e: any) {
      setStatus("Failed: " + friendlyError(e));
    } finally {
      endTake(seq);
    }
  }

  async function stopLive() {
    const wasDiarizing = diarOnRef.current;
    liveOn.current = false;
    orphanFinish = null;
    const seq = takeSeqRef.current;
    takeGenRef.current += 1;
    placeGenRef.current += 1;
    cancelSegment();
    stopDiarization();
    stopTick();
    const ranMs = activeMs();
    const seconds = Math.floor(ranMs / 1000);
    pausedRef.current = false;
    setPaused(false);
    setStatus("Finishing last segment…");
    await rollSegment(true);
    // The final roll wrote the marker its last time; the save clears it.
    const startedAt = takeStartRef.current;
    takeStartRef.current = null;
    setIsRecording(false);
    updateTakeService("Saving the recording…");
    if (await droppedShortTake(ranMs, startedAt, seq)) {
      closeLiveShare("the take was too short to keep");
      return;
    }
    if (segUris.current.length === 0) {
      setStatus("No audio captured.");
      await clearPending(startedAt ?? undefined);
      endTake(seq);
      return;
    }
    setStatus("Merging segments & saving…");
    try {
      const rec = await processStopLive({
        recordedAt: startedAt ?? undefined,
        segmentUris: segUris.current,
        lostSegments: lostSegRef.current,
        liveText: segTextRef.current.join(" "),
        durationSeconds: seconds,
        speakers: resolveSpeakers(),
        folder,
        language,
        settings,
        private: isPrivate,
        tags,
        place: placeRef.current,
        note,
        inputName: takeInputRef.current,
        meIncluded: meFromSlots(),
        shareId: liveShareId.current ?? undefined,
      });
      pushLive({ base: rec.base, speakers: rec.speakers, live: false });
      setLastRec(rec);
      setLiveText("");
      setLiveUrl("");
      // Auto-transcribe the merged recording (accurate diarized speakers + topic)
      // whenever an AssemblyAI key is set — same as a normal recording, so live
      // recordings don't sit untranscribed waiting for a manual Re-transcribe.
      const eligible = !!settings.assemblyAiKey;
      // Canonical: a merge into the recording's own object makes the server
      // transcribe it. Asking again here superseded that job with a second,
      // paid one.
      const serverTranscribes = await isCanonical();
      if (
        (wasDiarizing || eligible) &&
        !serverTranscribes &&
        !rec.mergePending &&
        rec.transcriptStatus !== "pending"
      ) {
        setStatus("Transcribing…");
        try {
          const done = await transcribeExisting(rec, settings);
          setLastRec(done);
          setStatus(`Saved: ${done.base}\nTranscribed · Upload: ${done.uploadStatus}`);
        } catch (e: any) {
          setStatus(
            `Saved: ${rec.base}\nTranscription failed (${String(
              e?.message ?? e
            )}) — reopen the app or tap "Re-transcribe"`
          );
        }
      } else {
        setStatus(
          `Saved: ${rec.base}\nUpload: ${rec.uploadStatus}` +
            (serverTranscribes
              ? rec.mergePending
                ? ` · transcribes once the audio is joined${rec.mergeError?.kind === "waiting" ? `\n${rec.mergeError.reason}` : ""}`
                : " · transcribing on the server"
              : eligible ? "" : " · add an AssemblyAI key to transcribe")
        );
      }
      setDiarUtt([]);
      setSpeakerHist(await getSpeakerHistory());
    } catch (e: any) {
      setStatus("Live save failed: " + friendlyError(e));
    } finally {
      endTake(seq);
    }
  }

  async function copyLiveUrl() {
    if (!liveUrl) return;
    await Clipboard.setStringAsync(liveUrl);
    setStatus("Live link copied.");
  }

  // What the 🎙 line says. Mid-take it is what Android really routed, when the
  // build can tell; before a take, what would be used.
  const want = takeWantRef.current;
  const micOff = isRecording && !!want && actual?.type === "builtin";
  const micLabel = isRecording && actual
    ? micOff
      ? `🎙 Phone mic · ${want!.name} not in use`
      : `🎙 ${actual.type === "builtin" ? "Phone mic" : actual.name}`
    : mic
      ? `🎙 ${mic.name}${isBluetooth(mic.type) ? " · Bluetooth" : ""}${mic.channels.includes(2) ? " · stereo" : ""}`
      : routed
        ? `🎙 ${routed.name}${routed.ext ? "" : " (phone mic)"}`
        : "🎙 Phone mic";
  const wiredIn = inputs.filter((i) => ["usb", "usb-headset", "usb-accessory", "wired"].includes(i.type));
  const btIn = inputs.filter((i, k, a) => isBluetooth(i.type) && a.findIndex((j) => j.name === i.name) === k);
  const canBt = hasCallMic();
  const micChoices: {
    key: string;
    name: string;
    note?: string;
    on: boolean;
    onPress?: () => void;
    always?: { on: boolean; toggle: () => void };
  }[] = [
    {
      key: "phone",
      name: "Phone mic",
      note: wiredIn.length ? "Unplug the wired or USB mic to use this." : undefined,
      on: !mic,
      onPress: wiredIn.length ? undefined : () => chooseOnce(btMics.length ? "phone" : null),
    },
    ...wiredIn.map((i) => ({
      key: `w${i.id}`,
      name: i.name,
      note: "Plugged in: used automatically.",
      on: mic?.id === i.id,
    })),
    ...btIn.map((i) => ({
      key: `b${i.id}`,
      name: i.name,
      note: !canBt
        ? "Needs the latest app install."
        : `Bluetooth${i.type === "ble" ? " LE Audio" : ": call quality"}, for the next recording only. Earbuds switch to call mode while recording.${wiredIn.length ? " A plugged-in mic still comes first." : ""}`,
      on: mic?.name === i.name,
      onPress: canBt && !wiredIn.length ? () => chooseOnce(i.name) : undefined,
      always: canBt ? { on: btMics.includes(i.name), toggle: () => toggleAlways(i.name) } : undefined,
    })),
    // Ticked devices that are not connected now, so a tick can always be
    // taken off from here, not only while the device happens to be around.
    ...btMics
      .filter((n) => !btIn.some((i) => i.name === n))
      .map((n) => ({
        key: `a${n}`,
        name: n,
        note: "Not connected now.",
        on: false,
        always: { on: true, toggle: () => toggleAlways(n) },
      })),
  ];

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <SignedOutBanner />

      {!isRecording ? (
        <View style={styles.presetRow}>
          {presets.map((p) => {
            const on = onPreset && applied?.name === p.name;
            return (
              <TouchableOpacity
                key={p.name}
                style={[styles.presetChip, on ? styles.presetChipOn : null]}
                onPress={() => applyPreset(p)}
                onLongPress={() => presetMenu(p)}
              >
                <Text
                  style={[styles.presetTxt, on ? styles.presetTxtOn : null]}
                >
                  {p.name}
                </Text>
              </TouchableOpacity>
            );
          })}
          {applied && !onPreset ? (
            <TouchableOpacity
              style={[styles.presetChip, styles.presetGhost]}
              onPress={() => updatePreset(applied)}
            >
              <Text style={styles.presetGhostTxt}>
                update &ldquo;{applied.name}&rdquo;
              </Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            style={[styles.presetChip, styles.presetGhost]}
            onPress={() => setSavingPreset((v) => !v)}
          >
            <Text style={styles.presetGhostTxt}>save as preset</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {presets.length > 0 && !isRecording ? (
        <Text style={styles.presetHint}>
          Long-press a preset to update or delete it.
        </Text>
      ) : null}

      {savingPreset && !isRecording ? (
        <View style={styles.presetSave}>
          <TextInput
            style={styles.presetInput}
            value={presetName}
            onChangeText={setPresetName}
            placeholder="preset name (e.g. Erica convo)"
            placeholderTextColor="#6b7280"
            autoFocus
            onSubmitEditing={storePreset}
          />
          <TouchableOpacity style={styles.presetSaveBtn} onPress={storePreset}>
            <Text style={styles.presetSaveTxt}>Save</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {isRecording ? null : (
      <TouchableOpacity
        onPress={() => {
          refreshMic();
          setPickerOpen((o) => !o);
        }}
      >
        <Text
          style={[
            styles.micLine,
            micOff ? styles.micLineOff : mic || routed?.ext || (actual && actual.type !== "builtin") ? styles.micLineOn : null,
          ]}
        >
          {micLabel}
          {pickerOpen ? "  ▴" : "  ▾"}
        </Text>
      </TouchableOpacity>
      )}
      {pickerOpen && !isRecording ? (
        <View style={styles.micPicker}>
          {micChoices.map((c) => (
            <View key={c.key} style={[styles.micOpt, c.on ? styles.micOptOn : null]}>
              <TouchableOpacity
                disabled={!c.onPress}
                onPress={() => {
                  c.onPress?.();
                  setPickerOpen(false);
                }}
              >
                <Text style={[styles.micOptName, c.on ? styles.micOptNameOn : null, !c.onPress && !c.on ? styles.micOptDim : null]}>
                  {c.on ? "● " : "○ "}
                  {c.name}
                </Text>
                {c.note ? <Text style={styles.micOptNote}>{c.note}</Text> : null}
              </TouchableOpacity>
              {c.always ? (
                <TouchableOpacity style={styles.micAlways} onPress={c.always.toggle} hitSlop={8}>
                  <Text style={[styles.micAlwaysTxt, c.always.on ? styles.micOptNameOn : null]}>
                    {c.always.on ? "☑" : "☐"} Always use when connected
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {isRecording && (
        <View style={styles.timerBox}>
          <View style={styles.timerRow}>
            <View style={styles.timerLeft}>
              <Text style={[styles.elapsed, paused && styles.elapsedPaused]}>
                {fmt(elapsed)}
              </Text>
              <Text style={styles.remaining} numberOfLines={1}>
                {liveOn.current ? (
                  "🔴 live"
                ) : paused ? (
                  "paused"
                ) : (
                  // Time left before the cap stops the take.
                  <Text style={styles.remainingLeft}>−{fmt(Math.max(0, durationH * 3600 - elapsed))}</Text>
                )}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.micLine, styles.micLineRec, micOff ? styles.micLineOff : actual && actual.type !== "builtin" ? styles.micLineOn : null]}
              >
                {micLabel}
              </Text>
            </View>
            <View style={styles.timerWave}>
              <LiveWave readNow={readNow} />
            </View>
          </View>
          <ActivityStrip buckets={buildBuckets()} />
          {warning ? <Text style={styles.warning}>{warning}</Text> : null}
        </View>
      )}

      {liveUrl ? (
        <View style={styles.shareBox}>
          <Text style={styles.shareLabel}>Live link — tap to copy</Text>
          <TouchableOpacity onPress={copyLiveUrl}>
            <Text style={styles.shareUrl} numberOfLines={1}>
              {liveUrl}
            </Text>
          </TouchableOpacity>
          <View style={styles.qrWrap}>
            <QRCode value={liveUrl} size={150} />
          </View>
        </View>
      ) : null}

      {liveOn.current && (liveText.length > 0 || diarUtt.length > 0) && (
        <View style={styles.liveBox}>
          <Text style={styles.liveHint}>
            {diarUtt.length > 0
              ? `🎨 speakers aligned · ${diarPasses} pass${
                  diarPasses === 1 ? "" : "es"
                } · ~$${diarCost.toFixed(2)}${diarBusy ? " · refreshing…" : ""}`
              : diarOnRef.current
              ? `≈ live text — aligning speakers${diarBusy ? " (running…)" : " soon…"}`
              : "≈ live text — speaker names resolve when you stop"}
          </Text>
          {diarUtt.length > 0 && (
            <View style={{ marginVertical: 8 }}>
              <SpeakerTimeline
                utterances={diarUtt}
                nameFor={(l) => nameForSpeaker(l, resolveSpeakers(), diarMap)}
              />
            </View>
          )}
          <ScrollView style={styles.scrollBox} nestedScrollEnabled>
            {diarUtt.length > 0 ? (
              diarUtt.map((u, i) => (
                <Text key={i} style={styles.liveLine}>
                  <Text
                    style={{
                      color: colorForLetter(u.speaker),
                      fontWeight: "700",
                    }}
                  >
                    {nameForSpeaker(u.speaker, resolveSpeakers(), diarMap)}:{" "}
                  </Text>
                  {u.text}
                </Text>
              ))
            ) : (
              <Text style={styles.liveLine}>{liveText}</Text>
            )}
          </ScrollView>

          <TouchableOpacity style={styles.liveCopy} onPress={copyLiveTranscript}>
            <Text style={styles.liveCopyTxt}>Copy transcript so far</Text>
          </TouchableOpacity>
          <View style={{ marginTop: 10 }}>
            <Select
              value={livePromptKey}
              options={PROMPT_PRESETS.map((p) => ({
                label: p.label,
                value: p.key,
              }))}
              onChange={(key) => {
                setLivePromptKey(key);
                if (key === "custom") setLivePrompt("");
                else {
                  const p = PROMPT_PRESETS.find((x) => x.key === key);
                  if (p && p.text) setLivePrompt(p.text);
                }
              }}
            />
          </View>
          <TouchableOpacity
            style={styles.liveAskBtn}
            onPress={runLivePrompt}
            disabled={liveAsking}
          >
            <Text style={styles.recTxt}>
              {liveAsking ? "Thinking…" : "Run on live transcript"}
            </Text>
          </TouchableOpacity>
          {liveAnswer ? (
            <ScrollView style={styles.answerScroll} nestedScrollEnabled>
              <Text style={styles.liveAnswer}>{liveAnswer}</Text>
            </ScrollView>
          ) : null}
        </View>
      )}

      {!isRecording && (
        <>
          <View style={styles.liveToggleRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.switchLabel}>Live transcribe (beta)</Text>
              <Text style={styles.metaLine}>
                See text as you record. Uses AssemblyAI; final speakers resolve
                on stop.
              </Text>
            </View>
            <Switch value={liveMode} onValueChange={setLiveMode} />
          </View>
          {liveMode && (
            <View style={styles.liveToggleRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.switchLabel}>Share live link</Text>
                <Text style={styles.metaLine}>
                  Get a public URL that updates as you talk (needs sign-in;
                  updates while the app is open).
                </Text>
              </View>
              <Switch value={shareLive} onValueChange={setShareLive} />
            </View>
          )}
          {liveMode && (
            <View style={styles.liveToggleRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.switchLabel}>Align speakers live</Text>
                <Text style={styles.metaLine}>
                  Re-runs full diarization on a widening interval (30s → 1m → 2m…)
                  so speaker colors align across the whole recording, then a final
                  accurate pass on stop. Needs sign-in · adds ≈ $
                  {(durationH * 0.48).toFixed(2)} for {durationH}h.
                </Text>
              </View>
              <Switch value={diarizeOn} onValueChange={setDiarizeOn} />
            </View>
          )}
        </>
      )}

      <SpeakerSelector
        count={count}
        names={names}
        history={speakerHist}
        onChange={(c, n) => {
          setCount(c);
          setNames(n);
        }}
      />

      <PlacementPicker
        value={{ folder, private: isPrivate, tags }}
        onChange={(p: Placement) => {
          setFolder(p.folder);
          setIsPrivate(p.private);
          setTags(p.tags);
        }}
        beside={
          <View>
            <Text style={styles.besideLabel}>WHAT IS THIS?</Text>
            <TextInput
              style={[styles.noteInput, { marginTop: 8 }]}
              value={note}
              onChangeText={setNote}
              placeholder="e.g. tyler explaining his work"
              placeholderTextColor="#6b7280"
              multiline
            />
          </View>
        }
      />



      <Text style={styles.label}>
        {isRecording ? "Time limit (hours)" : "Max duration (hours)"}
      </Text>
      <View style={styles.wrap}>
        {DURATION_PRESETS.map((h) => (
          <TouchableOpacity
            key={h}
            // Mid-take, a limit already passed would end the take on the
            // spot, with no question asked.
            disabled={isRecording && h * 3600 <= elapsed}
            style={[
              styles.chip,
              durationH === h && styles.chipOn,
              isRecording && h * 3600 <= elapsed && { opacity: 0.35 },
            ]}
            onPress={() => setDurationH(h)}
          >
            <Text style={[styles.chipTxt, durationH === h && styles.chipTxtOn]}>
              {h}h
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.langRow}>
        {LANGUAGES.map((l) => (
          <TouchableOpacity
            key={l}
            style={[styles.chip, styles.langChip, language === l && styles.chipOn]}
            onPress={() => setLanguage(l)}
            accessibilityLabel={l}
          >
            <Text numberOfLines={1} style={[styles.chipTxt, language === l && styles.chipTxtOn]}>
              {LANG_SHORT[l] ?? l}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {isRecording ? (
        <>
          {(
            <View style={styles.controlRow}>
              <TouchableOpacity
                style={[styles.pauseBtn]}
                onPress={paused ? resume : pause}
              >
                <Text style={styles.recTxt}>{paused ? "Resume" : "Pause"}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.recBtn, styles.recBtnOn, styles.flexBtn]}
                onPress={stop}
              >
                <Text style={styles.recTxt}>Stop & save</Text>
              </TouchableOpacity>
            </View>
          )}
          <TouchableOpacity style={styles.cancelBtn} onPress={cancel}>
            <Text style={styles.cancelTxt}>Cancel (discard)</Text>
          </TouchableOpacity>
        </>
      ) : (
        <TouchableOpacity style={styles.recBtn} onPress={start}>
          <Text style={styles.recTxt}>
            {liveMode ? "Start live recording" : "Start recording"}
          </Text>
        </TouchableOpacity>
      )}

      {status ? <Text style={styles.status}>{status}</Text> : null}
      {lastRec ? (
        <TouchableOpacity
          style={styles.viewBtn}
          onPress={() =>
            navigation.navigate("Detail", { rec: lastRec })
          }
        >
          <Text style={styles.viewTxt}>View recording →</Text>
          <Text style={[styles.status, { marginTop: 4 }]}>
            {`${lastRec.speakers.length ? `${lastRec.speakers.length} speaker${lastRec.speakers.length > 1 ? "s" : ""}` : "Speakers auto-detected"} · ${
              lastRec.language && lastRec.language !== "Auto" ? lastRec.language : "language auto"
            } — wrong? Change it there`}
          </Text>
        </TouchableOpacity>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { backgroundColor: "#0f1115", padding: 18, paddingTop: 48 },
  title: { color: "#fff", fontSize: 22, fontWeight: "700" },
  label: {
    color: "#9aa0a6",
    fontSize: 12,
    marginTop: 12,
    marginBottom: 6,
    textTransform: "uppercase",
    letterSpacing: 1,
  },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    backgroundColor: "#23262d",
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 18,
  },
  chipOn: { backgroundColor: "#3b82f6" },
  chipTxt: { color: "#cdd1d6", fontSize: 14 },
  chipTxtOn: { color: "#fff", fontWeight: "700" },
  liveToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginTop: 12,
    backgroundColor: "#1a1d23",
    borderRadius: 12,
    padding: 12,
  },
  switchLabel: { color: "#fff", fontSize: 15, fontWeight: "600" },
  shareBox: {
    backgroundColor: "#1a1d23",
    borderRadius: 12,
    padding: 14,
    marginTop: 14,
    alignItems: "center",
  },
  shareLabel: { color: "#9aa0a6", fontSize: 12, marginBottom: 6 },
  shareUrl: { color: "#60a5fa", fontSize: 13, marginBottom: 12 },
  qrWrap: { marginTop: 2 },
  liveBox: {
    backgroundColor: "#1a1d23",
    borderRadius: 12,
    padding: 14,
    marginTop: 14,
  },
  liveHint: { color: "#6b7280", fontSize: 12, marginTop: 8, marginBottom: 4 },
  scrollBox: { maxHeight: 200 },
  liveLine: { color: "#cdd1d6", fontSize: 14, lineHeight: 20, marginTop: 6 },
  liveCopy: {
    backgroundColor: "#23262d",
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
    marginTop: 12,
  },
  liveCopyTxt: { color: "#fff", fontWeight: "600" },
  liveAskBtn: {
    backgroundColor: "#3b82f6",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 10,
  },
  answerScroll: { maxHeight: 200, marginTop: 12 },
  liveAnswer: {
    color: "#cdd1d6",
    fontSize: 14,
    lineHeight: 20,
    backgroundColor: "#0f1115",
    borderRadius: 10,
    padding: 12,
  },
  timerBox: { alignItems: "center", marginVertical: 18 },
  timerRow: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
  timerLeft: { flex: 3, alignItems: "flex-start" },
  timerWave: { flex: 2, marginLeft: 12 },
  elapsed: { color: "#fff", fontSize: 40, fontWeight: "200", fontVariant: ["tabular-nums"] },
  elapsedPaused: { color: "#fbbf24" },
  remaining: { color: "#9aa0a6", fontSize: 12, marginTop: 2 },
  remainingLeft: { color: "#f87171", fontSize: 12, fontVariant: ["tabular-nums"] },
  micLineRec: { marginTop: 2 },
  metaLine: { color: "#6b7280", fontSize: 13, marginTop: 8 },
  warning: { color: "#f87171", fontSize: 14, marginTop: 10, textAlign: "center", lineHeight: 20 },
  controlRow: { flexDirection: "row", gap: 12, marginTop: 18 },
  pauseBtn: {
    backgroundColor: "#23262d",
    paddingVertical: 16,
    borderRadius: 14,
    alignItems: "center",
    width: 110,
  },
  flexBtn: { flex: 1, marginTop: 0 },
  recBtn: {
    backgroundColor: "#3b82f6",
    paddingVertical: 16,
    borderRadius: 14,
    alignItems: "center",
    marginTop: 18,
  },
  recBtnOn: { backgroundColor: "#ef4444" },
  recTxt: { color: "#fff", fontSize: 16, fontWeight: "700" },
  cancelBtn: { paddingVertical: 12, alignItems: "center", marginTop: 6 },
  cancelTxt: { color: "#9aa0a6", fontSize: 14, fontWeight: "600" },
  status: { color: "#9aa0a6", fontSize: 13, marginTop: 16, lineHeight: 19 },
  presetRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 },
  presetChip: {
    backgroundColor: "#1f3350",
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 11,
  },
  presetTxt: { color: "#cfe0ff", fontSize: 12.5, fontWeight: "700" },
  presetChipOn: { backgroundColor: "#2f6fd0" },
  presetTxtOn: { color: "#fff" },
  presetHint: { color: "#6b7280", fontSize: 11, marginTop: 6 },
  presetGhost: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: "#2d323b",
  },
  presetGhostTxt: { color: "#7c828a", fontSize: 12 },
  presetSave: { flexDirection: "row", gap: 8, marginTop: 8, alignItems: "center" },
  meRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 12,
  },
  meTxt: { color: "#e5e7eb", fontSize: 14 },
  noteInput: {
    backgroundColor: "#1a1d23",
    borderRadius: 8,
    color: "#fff",
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    minHeight: 44,
  },
  presetInput: {
    flex: 1,
    backgroundColor: "#1a1d23",
    borderRadius: 8,
    color: "#fff",
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  presetSaveBtn: {
    backgroundColor: "#2f6fd0",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  presetSaveTxt: { color: "#fff", fontSize: 13, fontWeight: "700" },
  micLine: { color: "#7c828a", fontSize: 12, marginTop: 8 },
  micLineOn: { color: "#6fd08c", fontWeight: "700" },
  besideLabel: { color: "#7c828a", fontSize: 11, fontWeight: "700", letterSpacing: 1.1 },
  langRow: { flexDirection: "row", gap: 4, marginTop: 14 },
  langChip: { flex: 1, alignItems: "center", paddingHorizontal: 2, paddingVertical: 7 },
  micLineOff: { color: "#f59e0b", fontWeight: "700" },
  micPicker: { alignSelf: "stretch", marginTop: 8, backgroundColor: "#1b1e24", borderRadius: 10, overflow: "hidden" },
  micOpt: { paddingVertical: 10, paddingHorizontal: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#2a2e36" },
  micOptOn: { backgroundColor: "#1f2a24" },
  micOptName: { color: "#d1d5db", fontSize: 14 },
  micOptNameOn: { color: "#6fd08c", fontWeight: "700" },
  micOptDim: { color: "#6b7280" },
  micOptNote: { color: "#7c828a", fontSize: 12, marginTop: 2 },
  micAlways: { marginTop: 4, paddingVertical: 6, alignSelf: "stretch" },
  micAlwaysTxt: { color: "#9aa0a6", fontSize: 14 },
  viewBtn: {
    backgroundColor: "#23262d",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 12,
  },
  viewTxt: { color: "#3b82f6", fontWeight: "700", fontSize: 15 },
});
