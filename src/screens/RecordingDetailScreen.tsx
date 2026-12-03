import { useEffect, useRef, useState } from "react";
import { setLabel, touch, adopt, changedKeys, confirmableLetters, settled, SOURCE_WORD } from "../attribution";
import ReviewCard from "../components/ReviewCard";
import { fmtWhen, fmtLength } from "../when";
import { placeLabel } from "../place";
import { Modal } from "react-native";
import { downloadUrlForPath } from "../firebase";
import { iconOf, useFolderIcons } from "../folderIcons";
import { enqueue, replayOutbox, outboxStatus, refusedEdits, retryRefused, discardRefused, onOutboxChange } from "../outbox";
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import * as Sharing from "expo-sharing";
import * as FileSystem from "expo-file-system/legacy";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import AudioPlayerBar from "../components/AudioPlayerBar";
import TranscriptBox, { TranscriptBoxHandle } from "../components/TranscriptBox";
import { useAudioPlayer } from "expo-audio";
import SpeakerSelector from "../components/SpeakerSelector";
import SpeakerRemap from "../components/SpeakerRemap";
import SpeakerTimeline from "../components/SpeakerTimeline";
import PlacementPicker, { Placement } from "../components/PlacementPicker";
import { alwaysPrivate } from "../placement";
import Select from "../components/Select";
import { colorForLetter } from "../colors";
import {
  audioPath,
  transcriptPath,
  aaiJsonPath,
  readTranscript,
  writeTranscript,
  readAaiJson,
  writeMeta,
  moveToFolder,
  listRecordings,
  ROOT,
} from "../recordings";
import {
  deleteRemoteRecording,
  downloadRemoteFile,
  remoteObjectPath,
  isFirebaseConfigured,
  isSignedIn,
  uploadRecording,
  publishShare,
  unpublishShare,
  shareUrl,
} from "../firebase";
import * as flow from "../recordingFlow";
import { transcribeExisting, deleteEverywhere, isPlainError, retryPendingMerges } from "../recordingFlow";
import { isCanonical, onCloudChange, getPeople, Person, updateShareNames, flushUploads } from "../cloud";
import { friendlyError, transcriptionFailure, isPermanentRefusal } from "../errors";
import { canUploadNow } from "../network";
import { readMeta, commitMeta } from "../recordings";
import { remoteCanonicalPath } from "../firebase";
import { pushMeta, recordEdit, sendEdits } from "../outbox";
import { isLayoutV2, idDir } from "../recordings";
import {
  summarize,
  renderTranscript,
  nameForSpeaker,
  Utterance,
} from "../transcription";
import {
  getSettings,
  getSpeakerHistory,
  rememberFolder,
  rememberSpeakers,
} from "../storage";
import { Recording, Settings } from "../types";

import { DEFAULT_SUMMARY_PROMPT, PROMPT_PRESETS } from "../prompts";
import type { RootStackParamList } from "../../App";

type Props = NativeStackScreenProps<RootStackParamList, "Detail">;

// Mirrors the Record screen. "Auto" detects instead of pinning.
const AI_BUTTONS = [
  { key: "summary", icon: "📝", label: "Summary" },
  { key: "actions", icon: "✅", label: "Action items" },
  { key: "highlights", icon: "✨", label: "Highlights & quotes" },
  { key: "custom", icon: "✏️", label: "Custom" },
];
const DETAIL_LANGUAGES = ["Auto", "English", "French", "Spanish", "German", "Arabic"];

function tstamp(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function toNames(speakers: string[]): (string | null)[] {
  return speakers.map((s) => (/^Speaker \d+$/.test(s) ? null : s));
}
function toSpeakers(names: (string | null)[]): string[] {
  return names.map((n, i) => (n && n.trim() ? n.trim() : `Speaker ${i + 1}`));
}

export default function RecordingDetailScreen({ route, navigation }: Props) {
  const [rec, setRec] = useState<Recording>(route.params.rec);
  const [isRemote, setIsRemote] = useState(!!route.params.remote);
  // v2: an entry the listener restored has a sidecar but no audio yet; the
  // disk, not the route, says whether the download button is needed.
  useEffect(() => {
    if (!isLayoutV2()) return;
    FileSystem.getInfoAsync(audioPath(rec)).then((i) => setIsRemote(!i.exists)).catch(() => {});
  }, [rec.id]);
  // The transcript pair on screen and the revision it came from, loaded
  // together: letter edits are bound to THIS revision, not to whatever the
  // sidecar says by the time the tap lands.
  const [loadedRev, setLoadedRev] = useState<number>(0);
  const revisionBehind = isLayoutV2() && !!rec.transcriptRevision && loadedRev !== rec.transcriptRevision;
  const shownRev = isLayoutV2() ? loadedRev : (rec.transcriptRevision ?? 0);
  const [transcript, setTranscript] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [speakerHist, setSpeakerHist] = useState<string[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  useEffect(() => { getPeople().then(setPeople); }, []);
  const [summaryPrompt, setSummaryPrompt] = useState(DEFAULT_SUMMARY_PROMPT);
  const [presetKey, setPresetKey] = useState(route.params.rec.summary ? "summary" : "");
  const [summary, setSummary] = useState<string>(route.params.rec.summary ?? "");
  const [summarizing, setSummarizing] = useState(false);
  const [utterances, setUtterances] = useState<Utterance[] | null>(null);
  // Speakers being changed while a transcription runs: kept here until restart.
  const [respeak, setRespeak] = useState<(string | null)[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const folderIcons = useFolderIcons();
  const [rerun, setRerun] = useState(false);
  const [rerunN, setRerunN] = useState(2);
  const [showPlacement, setShowPlacement] = useState(false);
  const [menu, setMenu] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  // What the review card's clips play: the local file, else the cloud copy.
  const [clipSource, setClipSource] = useState<string | null>(null);
  useEffect(() => {
    // Runs overlap: downloading the audio flips isRemote while the cloud run
    // is still waiting on its signed URL. Without this the cloud answer could
    // land after the local one and win, recreating the player on the cloud
    // copy — the position lost and offline playback broken until reopened.
    let cancelled = false;
    (async () => {
      const local = await FileSystem.getInfoAsync(audioPath(rec)).catch(() => ({ exists: false }));
      if (cancelled) return;
      // Joined in the cloud while the phone still holds the first segment:
      // play the whole recording from the cloud.
      if (local.exists && !rec.mergeLocalPending) return setClipSource(audioPath(rec));
      let url: string | null = null;
      try { url = await downloadUrlForPath(remoteCanonicalPath(rec.id, "audio.m4a")); } catch {}
      if (!cancelled) setClipSource(url);
    })();
    return () => {
      cancelled = true;
    };
  }, [rec.id, isRemote, !!rec.mergeLocalPending]);
  // One player for the play bar, the voice lanes and the transcript, so all
  // three show the same position.
  const player = useAudioPlayer(clipSource, { updateInterval: 200 });
  const transcriptBox = useRef<TranscriptBoxHandle>(null);
  const [langSheet, setLangSheet] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const insets = useSafeAreaInsets();

  // A re-run that failed leaves the published transcript current: it stays
  // usable, with a note, instead of disappearing behind "error".
  const failedRerun = rec.transcriptStatus === "error" && !!rec.transcriptRevision;
  const pending =
    rec.transcriptStatus === "pending" || rec.transcriptStatus === "processing";
  // So does a re-run in progress: the transcript from before stays on screen.
  const rerunning = pending && !!rec.transcriptRevision && isLayoutV2();
  const done = rec.transcriptStatus === "done" || failedRerun || rerunning;
  // "stuck": the server lost AssemblyAI's answer; the job may still run there.
  const stuck = rec.transcriptStatus === "error" && !!rec.transcriptStuck;
  const failure = rec.transcriptStatus === "error" && !stuck ? transcriptionFailure(rec.transcriptError) : null;
  const canRetry = !failure || failure.retry;
  // The phone's file is only the first segment until the join lands here.
  const partialAudio = !!rec.mergePending || !!rec.mergeLocalPending;
  // Deleted on another device while open: leave instead of failing every action.
  const deleting = useRef(false);
  // Edits the server refused: the phone shows them, the cloud does not have them.
  const [refused, setRefused] = useState<{ fields: string[]; reason: string }[]>([]);
  useEffect(() => {
    const load = () => { refusedEdits(rec.id).then(setRefused).catch(() => {}); };
    load();
    return onOutboxChange(load);
  }, [rec.id]);
  const canUseTranscript = done && !isRemote && !!transcript;
  // A speaker's name everywhere on this screen: its label first (whoever set
  // it), then the legacy map, then the key itself.
  const nameOf = (L: string) => rec.speakerLabels?.[L]?.name || nameForSpeaker(L, rec.speakers, rec.speakerMap);
  // What leaves the phone (copy, share, public link) carries the names as they
  // stand now, from the labels rather than the map the stored .txt was
  // rendered with. A single model guess or a voice-only match is not sent out
  // as a name until confirmed. Mirrors publicSpeakerMap in functions/lib.js.
  function liveMap(r: Recording = rec): Record<string, string> | undefined {
    const labels = r.speakerLabels ?? {};
    if (!Object.keys(labels).length) return r.speakerMap;
    // A withheld voice is pushed as "Speaker X" explicitly: a reader missing
    // the key falls back on its own (older pages named it by list position).
    const map: Record<string, string> = {};
    for (const [k, l] of Object.entries(labels)) {
      map[k] = l && (settled(l) || ["ai-review", "channel", "aai"].includes(l.by)) && l.name.trim() ? l.name : /^[A-Z]$/.test(k) ? `Speaker ${k}` : "Unnamed voice";
    }
    return Object.keys(map).length ? map : undefined;
  }
  // The language to read it as: your pick, else what detection found.
  const pickedLanguage = rec.language && rec.language !== "Auto" ? rec.language : "";
  const shownLanguage = pickedLanguage || rec.detectedLanguage || "";
  /** A naming edit reaches the public link too, not only the phone. */
  function shareNames(r: Recording) {
    if (r.shareId && isFirebaseConfigured && isSignedIn()) updateShareNames(r.shareId, shownRev, liveMap(r)).catch(() => {});
  }
  const liveText = () => (utterances?.length ? renderTranscript(utterances, rec.speakers, liveMap()) : transcript);

  // A transcript finishing or an edit landing from the Mac while this screen
  // is open: re-read the sidecar and its files.
  // Reads the pair and its revision, then publishes all three in one go.
  async function loadPair(r: Recording) {
    const [t, u] = await Promise.all([readTranscript(r), readAaiJson(r)]);
    setTranscript(t);
    setUtterances(u);
    // Remember which voices this transcript has, so the library colours by
    // them (labels can outlive the run they were made for).
    const keys = u ? Array.from(new Set(u.map((x) => x.speaker))).sort() : null;
    const current = !isLayoutV2() || (r.transcriptLocalRev ?? 0) === (r.transcriptRevision ?? 0);
    if (keys && current && JSON.stringify(keys) !== JSON.stringify(r.speakerKeys ?? null)) {
      // Re-checked inside the lock: a newer revision installed meanwhile wins.
      commitMeta(r, (cur) => (cur.transcriptRevision === r.transcriptRevision && cur.transcriptLocalRev === r.transcriptLocalRev ? { ...cur, speakerKeys: keys } : cur))
        .then((n) => setRec(n)).catch(() => {});
    }
    setLoadedRev(isLayoutV2() ? (r.transcriptLocalRev ?? 0) : (r.transcriptRevision ?? 0));
  }
  function leaveDeleted() {
    if (deleting.current) return;
    deleting.current = true;
    Alert.alert("Recording deleted", "It was deleted on another device, so it is gone from this phone too.");
    navigation.goBack();
  }
  useEffect(() => onCloudChange(async () => {
    const cur = await readMeta(rec.id).catch(() => null);
    if (!cur) {
      // Gone means the folder is gone, not one unreadable read.
      const dir = await FileSystem.getInfoAsync(idDir(rec)).catch(() => ({ exists: true }));
      return isLayoutV2() && !dir.exists ? leaveDeleted() : undefined;
    }
    if (!isRemote) await loadPair(cur);
    setRec(cur);
  }), [rec.id, isRemote]);

  useEffect(() => {
    (async () => {
      setSpeakerHist(await getSpeakerHistory());
      if (!isRemote) await loadPair(rec);
    })();
  }, [isRemote, rec.id, rec.transcriptLocalRev]);

  // Under v2 a transcript write names the revision it belongs to, and is
  // refused inside the lock if that revision is no longer the installed one.
  function sameRev(cur: Recording) {
    if (isLayoutV2() && (cur.transcriptLocalRev ?? 0) !== loadedRev) throw new Error("transcript revision changed");
    return cur;
  }

  /** Checked before a naming edit is queued: once queued, a label made on the
   *  old transcript would be sent, and refused, whatever the screen says. */
  async function transcriptMoved(): Promise<boolean> {
    if (!isLayoutV2()) return false;
    const cur = await readMeta(rec.id).catch(() => null);
    if (!cur) { leaveDeleted(); return true; }
    if ((cur.transcriptLocalRev ?? 0) === loadedRev && (!cur.transcriptRevision || cur.transcriptRevision === loadedRev)) return false;
    Alert.alert("New transcript arrived", "Nothing was saved. Name the voices on the new one once it shows.");
    return true;
  }

  async function downloadFromCloud() {
    setBusy("Downloading…");
    if (await isCanonical()) {
      // Into a temporary file, renamed only once complete: a partial file at
      // the audio path would pass for the recording on the next open.
      const part = `${FileSystem.cacheDirectory}dl_${rec.id.replace(/[^0-9A-Za-z]/g, "")}.m4a`;
      try {
        await FileSystem.makeDirectoryAsync(idDir(rec), { intermediates: true });
        const ok = await downloadRemoteFile(remoteCanonicalPath(rec.id, "audio.m4a"), part);
        const info = await FileSystem.getInfoAsync(part);
        if (!ok || !info.exists || !info.size) throw new Error("download incomplete");
        await FileSystem.moveAsync({ from: part, to: audioPath(rec) });
        setIsRemote(false);
      } catch {
        await FileSystem.deleteAsync(part, { idempotent: true }).catch(() => {});
        Alert.alert("Download failed", isSignedIn()
          ? "The audio could not be downloaded completely (no connection, or the cloud has no audio for it yet). Nothing was changed on the phone; try again later."
          : "Sign in (Settings) to download the audio.");
      }
      setBusy("");
      return;
    }
    await FileSystem.makeDirectoryAsync(`${ROOT}${rec.folder}/`, {
      intermediates: true,
    });
    await downloadRemoteFile(remoteObjectPath(rec, "m4a"), audioPath(rec));
    await downloadRemoteFile(
      remoteObjectPath(rec, "txt"),
      transcriptPath(rec)
    );
    await writeMeta(rec);
    setIsRemote(false);
    setBusy("");
  }

  async function copyTranscript() {
    if (!canUseTranscript || !transcript) return;
    await Clipboard.setStringAsync(liveText() ?? transcript);
    flashCopied();
  }

  async function shareText() {
    const name = (rec.topic || rec.base).replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || rec.base;
    const uri = `${FileSystem.cacheDirectory}${name}.txt`;
    await FileSystem.writeAsStringAsync(uri, liveText() ?? "");
    await shareFile(uri);
  }

  function flashCopied() {
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  async function runSummary(prompt: string) {
    if (!transcript) return;
    const settings = await getSettings();
    if (!settings.anthropicKey) {
      Alert.alert("Add your Anthropic key in Settings first");
      return;
    }
    // Deleted elsewhere: don't pay for a summary that can't be kept.
    if (isLayoutV2() && !(await readMeta(rec.id).catch(() => null))) return leaveDeleted();
    setSummarizing(true);
    try {
      const out = await summarize(liveText() ?? transcript, prompt, settings);
      setSummary(out);
      const next = await commitMeta(rec, (cur) => ({ ...cur, summary: out }));
      setRec(next);
    } catch (e: any) {
      Alert.alert("Summary failed", friendlyError(e));
    }
    setSummarizing(false);
  }

  async function copySummary() {
    if (!summary) return;
    await Clipboard.setStringAsync(summary);
    flashCopied();
  }

  async function publish() {
    if (!isSignedIn()) {
      Alert.alert("Sign in first", "Cloud sign-in is required to publish.");
      return;
    }
    if (rec.private || alwaysPrivate(rec.folder)) {
      Alert.alert("Private recording", "A private recording can't have a public link. Unlock it first.");
      return;
    }
    if (revisionBehind) { Alert.alert("New transcript downloading", "Publish once it has arrived, so the link shows the new transcript with its names."); return; }
    setShareBusy(true);
    try {
      const { shareId, url } = await publishShare({ ...rec, speakerMap: liveMap(), language: shownLanguage }, utterances ?? []);
      const preview = touch({ ...rec, shareId }, "shareId");
      await recordEdit(preview, { shareId });
      const next = await commitMeta(rec, (cur) => adopt(cur, preview, ["shareId"]));
      setRec(next);
      await sendEdits(next);
      await Clipboard.setStringAsync(url);
      Alert.alert("Published — link copied", url);
    } catch (e: any) {
      Alert.alert("Publish failed", friendlyError(e));
    }
    setShareBusy(false);
  }

  async function unpublish() {
    if (!rec.shareId) return;
    setShareBusy(true);
    try {
      // Firestore holds an offline delete until it reaches the server, so the
      // spinner would spin until then. The link counts as closed only once
      // the cloud confirms it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([unpublishShare(rec.shareId), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("client is offline")), 20000);
      })]).finally(() => clearTimeout(timer));
      const preview = touch({ ...rec, shareId: undefined }, "shareId");
      await recordEdit(preview, { shareId: null });
      const next = await commitMeta(rec, (cur) => adopt(cur, preview, ["shareId"]));
      setRec(next);
      await sendEdits(next);
    } catch (e: any) {
      Alert.alert("Not unpublished", `${friendlyError(e)} The link is still public until this succeeds.`);
    }
    setShareBusy(false);
  }

  async function copyShareLink() {
    if (!rec.shareId) return;
    await Clipboard.setStringAsync(shareUrl(rec.shareId));
    flashCopied();
  }

  async function remapSpeaker(letter: string, name: string) {
    if (!utterances) return;
    if (revisionBehind) { Alert.alert("New transcript downloading", "Label speakers once it has arrived."); return; }
    // A name belongs to one letter unless there are more letters than people,
    // so assigning it here takes it away from whichever letter had it.
    const mayShare =
      new Set(utterances.map((u) => u.speaker)).size > rec.speakers.length;
    const base = Object.fromEntries(
      Object.entries(rec.speakerMap ?? {}).filter(
        ([l, n]) => mayShare || l === letter || n !== name
      )
    );
    const settings = await getSettings();
    // setLabel carries a legacy map forward as labels of unknown provenance
    // and only ever changes the one letter; the duplicate-name rule above is
    // re-checked by the server against the merged state and refused, not
    // silently dropped, if it would give one name to two letters.
    const preview = setLabel(rec, letter, name, "user", settings.ownerName);
    // Queue first, then write locally, then send: the per-letter patch names
    // the transcript revision it was made against so a re-run since refuses it.
    const stamps = preview.fieldsUpdatedAt ?? {};
    const patch: Record<string, unknown> = { [`speakerLabels.${letter}`]: preview.speakerLabels?.[letter] ?? null };
    if (preview.speakerId !== rec.speakerId) patch.speakerId = preview.speakerId ?? null;
    if (preview.meIncluded !== rec.meIncluded) patch.meIncluded = preview.meIncluded;
    if (await transcriptMoved()) return;
    await enqueue(preview, patch, stamps, shownRev);
    const keys = changedKeys(rec, preview);
    let next: Recording;
    try {
      next = await commitMeta(rec, (cur) => adopt(sameRev(cur), preview, keys));
    } catch {
      Alert.alert("New transcript arrived", "Label speakers again on the new one.");
      return;
    }
    const nextMap = next.speakerMap ?? { ...base, [letter]: name };
    const nextText = renderTranscript(utterances, rec.speakers, nextMap);
    setRec(next);
    setTranscript(nextText);
    await writeTranscript({ ...next, transcriptLocalRev: loadedRev }, nextText);
    if (isFirebaseConfigured && isSignedIn()) {
      // Legacy: the re-rendered transcript text goes up as a file. Canonical:
      // the patch is sent; the stored transcript-rN.txt keeps the names it was
      // published with, and the public link is updated here.
      if (!(await isCanonical())) uploadRecording(next, { skipAudio: !!next.mergedInCloud }).catch(() => {});
      replayOutbox().catch(() => {});
      shareNames(next);
    }
  }

  /** One tap: every label a model or the voice set becomes the user's, and
   *  the review flag clears. Same outbox path as any label edit. */
  /**
   * The one path for every naming tap: ✓ on a voice, a name picked or typed,
   * a merge, "Confirm all", "Set aside". Each becomes your label. When that
   * leaves every voice of the transcript named by you, a red flag is answered
   * and cleared in the same edit.
   */
  // A name typed or suggested links to the CRM only when exactly one person has it.
  const personFor = (name: string) => {
    const hits = people.filter((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    return hits.length === 1 ? hits[0].id : undefined;
  };
  async function confirmSpeakers(named?: { letter: string; name: string; evidence?: string; personId?: string }[]) {
    if (revisionBehind) { Alert.alert("New transcript downloading", "Label speakers once it has arrived."); return; }
    const now = (await readMeta(rec.id).catch(() => null)) ?? rec;
    if (now.transcriptStatus === "pending" || now.transcriptStatus === "processing") {
      Alert.alert("Transcribing again", "Name the voices once the new transcript has arrived.");
      return;
    }
    const settings = await getSettings();
    const list: { letter: string; name: string; evidence?: string; personId?: string }[] = named ?? confirmableLetters(rec).map((L) => ({ letter: L, name: rec.speakerLabels![L].name }));
    let preview: Recording = rec;
    for (const { letter, name, evidence, personId } of list) {
      preview = setLabel(preview, letter, name, "user", settings.ownerName, personId ?? (name ? personFor(name) : undefined));
      if (evidence) preview = { ...preview, speakerLabels: { ...preview.speakerLabels!, [letter]: { ...preview.speakerLabels![letter], evidence } } };
    }
    const voices = Array.from(new Set((utterances ?? []).map((u) => u.speaker)));
    const allMine = voices.length > 0 && voices.every((k) => settled(preview.speakerLabels?.[k]));
    const clearFlag = !!rec.reviewFlag && allMine;
    if (clearFlag) preview = touch({ ...preview, reviewFlag: null }, "reviewFlag");
    const patch: Record<string, unknown> = {};
    for (const { letter } of list) patch[`speakerLabels.${letter}`] = preview.speakerLabels?.[letter] ?? null;
    if (preview.speakerId !== rec.speakerId) patch.speakerId = preview.speakerId ?? null;
    if (preview.meIncluded !== rec.meIncluded) patch.meIncluded = preview.meIncluded;
    if (clearFlag) patch.reviewFlag = null;
    if (await transcriptMoved()) return;
    await enqueue(preview, patch, preview.fieldsUpdatedAt ?? {}, shownRev);
    const keys = changedKeys(rec, preview);
    try {
      const next = await commitMeta(rec, (cur) => adopt(sameRev(cur), preview, keys));
      setRec(next);
      shareNames(next);
    } catch {
      Alert.alert("New transcript arrived", "Check the speakers on the new one.");
      return;
    }
    await sendEdits(preview);
  }

  async function shareFile(uri: string) {
    if (!(await Sharing.isAvailableAsync())) {
      Alert.alert("Sharing unavailable on this device");
      return;
    }
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) {
      Alert.alert("File not found", "Download it from cloud first.");
      return;
    }
    try { await Sharing.shareAsync(uri); } catch (e: any) { Alert.alert("Share failed", friendlyError(e)); }
  }

  function shareAudio() {
    if (partialAudio) {
      Alert.alert("Audio not complete yet", rec.mergeLocalPending
        ? "The full recording is in the cloud, but this phone still has only its first part. Share it once the full audio has downloaded (open the Library and tap Sync)."
        : "The parts of this recording are still being joined; this phone has only the first part. Share it once the audio is finished.");
      return;
    }
    shareFile(audioPath(rec));
  }

  /** Waits for this recording's queued edits to reach the server: a run
   *  started before them would pay for one with the old settings. */
  async function editsSent(): Promise<boolean> {
    await replayOutbox().catch(() => {});
    const q = await outboxStatus(rec.id);
    if (q.stuck) {
      Alert.alert("Not saved in the cloud", "The cloud refused an edit to this recording (shown at the top), so a new run would use the old settings. Discard it or send it again first.");
      return false;
    }
    // A recording the cloud refused is never created there, so its edits
    // wait behind it and being online changes nothing: the upload has to be
    // retried first (shown above). Saying "once you are online" sent the
    // owner to wait for something that would never happen.
    if (q.pending && rec.syncError) {
      Alert.alert("Not sent yet", "The cloud refused this recording's upload (shown above), so the change cannot reach it. Retry the upload first.");
      return false;
    }
    if (q.pending) {
      Alert.alert("Not sent yet", "The change is saved on the phone but has not reached the cloud, so a new run would use the old settings. Try again once you are online.");
      return false;
    }
    return true;
  }

  async function doTranscribe(target: Recording = rec) {
    const settings = await getSettings();
    if (!settings.assemblyAiKey && !(await isCanonical())) {
      Alert.alert("Add your AssemblyAI key in Settings first");
      return;
    }
    setBusy("Transcribing… (this can take minutes)");
    try {
      const updated = await transcribeExisting(target, settings);
      setRec(updated);
      setTranscript(await readTranscript(updated));
      if ((await isCanonical()) && updated.uploadStatus === "pending" && !updated.mergedInCloud) {
        Alert.alert("Not uploaded yet", updated.mergePending
          ? "Its audio is still being joined. The server transcribes it once that finishes."
          : "No connection, or uploads aren't allowed on this network (Settings). It uploads by itself when it can, and the server then transcribes it with speakers.");
      }
    } catch (e: any) {
      Alert.alert(isPlainError(e) ? "Can't transcribe yet" : "Transcription not started", friendlyError(e));
    }
    setBusy("");
  }

  /** The count was wrong: save it, make sure the server has it, then start
   *  over. A re-run supersedes the job in flight. */
  async function restartWithSpeakers(names: (string | null)[]) {
    setRespeak(null);
    if (!(await saveSpeakers(names))) return;
    // Only this recording's edits matter here; another recording's unsent
    // edit says nothing about this one.
    if (!(await editsSent())) return;
    const now = (await readMeta(rec.id).catch(() => null)) ?? rec;
    try {
      setRec(await transcribeExisting(now, await getSettings()));
    } catch (e: any) {
      // Audio still uploading: the job has not started and will pick the new
      // count up when it does.
      if (!/no audio/i.test(String(e?.message ?? e))) Alert.alert("Restart failed", friendlyError(e));
    }
  }

  async function changeFolder(folder: string, p?: Placement, clearSuggestion = !!rec.folderSuggestion) {
    if (folder === rec.folder) return;
    // Privacy only ever goes up: an always-private folder locks what moves in.
    if (alwaysPrivate(folder) && !rec.private) p = { folder, private: true, tags: p?.tags ?? [] };
    setBusy("Moving…");
    const from = rec;
    if (await isCanonical()) {
      // A field, stamped, through the outbox. Tags belong to the folder's
      // vocabulary, so a move clears or replaces them.
      const preview = touch({ ...rec, folder, ...(p ? { private: p.private, tags: p.tags } : {}), ...(clearSuggestion ? { folderSuggestion: null } : {}) },
        "folder", ...(p ? ["private", "tags"] : []), ...(clearSuggestion ? ["folderSuggestion"] : []));
      await recordEdit(preview, { folder, ...(p ? { private: p.private, tags: p.tags } : {}), ...(clearSuggestion ? { folderSuggestion: null } : {}) });
      const moved = await commitMeta(rec, (cur) => adopt(cur, preview, changedKeys(rec, preview)));
      await rememberFolder(folder);
      setRec(moved);
      await sendEdits(moved);
      setBusy("");
      return;
    }
    // The cloud copy can hold files this phone never had — a transcript
    // repaired server-side, for instance. The move re-uploads what's local and
    // deletes the old path, so anything only in the cloud has to come down
    // first or it goes with the old folder.
    if (isFirebaseConfigured && isSignedIn()) {
      await downloadRemoteFile(
        remoteObjectPath(rec, "txt"),
        transcriptPath(rec)
      ).catch(() => {});
      await downloadRemoteFile(
        remoteObjectPath(rec, "aai.json"),
        aaiJsonPath(rec)
      ).catch(() => {});
    }
    const moved = await moveToFolder(rec, folder);
    // Tags belong to the folder's vocabulary, so a move clears them.
    const next = p ? { ...moved, private: p.private, tags: p.tags } : moved;
    if (p) await writeMeta(next);
    await rememberFolder(folder);
    setRec(next);
    if (isFirebaseConfigured && isSignedIn()) {
      // The cloud copy carries the folder in its path, so a move is a
      // re-upload — and the old path has to go, or the API lists the
      // recording twice, once with its stale folder.
      await uploadRecording(next, { skipAudio: !!next.mergedInCloud }).catch(() => {});
      await deleteRemoteRecording(from).catch(() => {});
    }
    setBusy("");
  }

  /**
   * The language pins what AssemblyAI transcribes in — a wrong pin produces
   * phonetic nonsense rather than a rough transcript — so changing it offers to
   * run again. "Auto" means detect, which is what a forgotten setting should be.
   */
  async function changeLanguage(language: string) {
    if (language === rec.language) return;
    const preview = touch({ ...rec, language }, "language");
    await recordEdit(preview, { language });
    const next = await commitMeta(rec, (cur) => adopt(cur, preview, ["language"]));
    setRec(next);
    await sendEdits(next);
    if (pending) {
      Alert.alert("Language changed", `Restart the transcription in ${language === "Auto" ? "auto-detect" : language}?`, [
        { text: "Let it finish", style: "cancel" },
        { text: "Restart now", onPress: async () => { if (await editsSent()) doTranscribe(next); } },
      ]);
    } else if (rec.transcriptStatus === "done") {
      Alert.alert(
        "Language changed",
        `The transcript was made in ${pickedLanguage || (rec.detectedLanguage ? `${rec.detectedLanguage} (auto-detected)` : "auto")}. Run it again in ${
          language === "Auto" ? "auto-detect" : language
        }?`,
        [
          { text: "Later", style: "cancel" },
          { text: "Transcribe again", onPress: async () => { if (await editsSent()) doTranscribe(next); } },
        ]
      );
    }
  }

  /** Filing for the archive. The folder is a real move; the rest is metadata. */
  async function savePlacement(p: Placement) {
    if (p.folder !== rec.folder) return changeFolder(p.folder, p);
    const preview = touch({ ...rec, private: p.private, tags: p.tags }, "private", "tags");
    await recordEdit(preview, { private: p.private, tags: p.tags });
    const next = await commitMeta(rec, (cur) => adopt(cur, preview, ["private", "tags"]));
    setRec(next);
    await sendEdits(next);
  }

  /**
   * Every view resolves a speaker through nameForSpeaker, where speakerMap wins
   * over the speakers list — so renaming a slot changed nothing at all while a
   * map existed: talk time, the transcript and the remap rows all kept the old
   * names. The rename now carries through the map by position, re-renders the
   * stored transcript, and pushes both to the cloud.
   */
  async function saveSpeakers(names: (string | null)[]): Promise<boolean> {
    const speakers = toSpeakers(names);
    const renamed: Record<string, string> = {};
    rec.speakers.forEach((old, i) => {
      if (speakers[i] && speakers[i] !== old) renamed[old] = speakers[i];
    });
    const nextMap = rec.speakerMap
      ? Object.fromEntries(
          Object.entries(rec.speakerMap)
            .map(([letter, name]) => [letter, renamed[name] ?? name])
            // a name that no longer exists would pin the letter to a ghost
            .filter(([, name]) => speakers.includes(name as string))
        )
      : undefined;
    let next: Recording = touch({ ...rec, speakers, speakerMap: nextMap }, "speakers");
    const patch: Record<string, unknown> = { speakers };
    // A renamed slot renames the letter(s) carrying the old name, as a user
    // label on each, so provenance follows the edit rather than being lost.
    for (const [l, n] of Object.entries(nextMap ?? {})) {
      if (rec.speakerMap?.[l] !== n) {
        next = setLabel(next, l, n as string, "user", (await getSettings()).ownerName);
        patch[`speakerLabels.${l}`] = next.speakerLabels?.[l] ?? null;
      }
    }
    if (await transcriptMoved()) return false;
    await recordEdit(next, patch, shownRev);
    const preview = next;
    const keys = changedKeys(rec, preview);
    try {
      next = await commitMeta(rec, (cur) => ({ ...adopt(sameRev(cur), preview, keys), speakerMap: nextMap }));
    } catch {
      Alert.alert("New transcript arrived", "Rename speakers again on the new one.");
      return false;
    }
    setRec(next);
    shareNames(next);
    await rememberSpeakers(speakers.filter((s) => !/^Speaker \d+$/.test(s)));

    if (utterances && utterances.length) {
      const text = renderTranscript(utterances, speakers, nextMap);
      setTranscript(text);
      await writeTranscript({ ...next, transcriptLocalRev: loadedRev }, text);
    }
    await sendEdits(next);
    return true;
  }

  /** Takes the name off a voice (it goes back to "Speaker X"). Taking your
   *  own name off is how you say you are not that voice. */
  async function removeName(L: string) {
    const lab = rec.speakerLabels?.[L];
    let preview: Recording = rec;
    const patch: Record<string, unknown> = {};
    const labels = { ...(rec.speakerLabels ?? {}) };
    delete labels[L];
    preview = touch({ ...preview, speakerLabels: labels, speakerMap: Object.fromEntries(Object.entries(labels).map(([k, l]) => [k, l.name])) }, `speakerLabels.${L}`);
    patch[`speakerLabels.${L}`] = null;
    const owner = ((await getSettings()).ownerName || "").trim().toLowerCase();
    if (rec.speakerId === L || (lab && owner && lab.name.trim().toLowerCase() === owner)) {
      preview = touch({ ...preview, speakerId: undefined }, "speakerId");
      patch.speakerId = null;
      const stillMe = Object.values(labels).some((l) => owner && l.name.trim().toLowerCase() === owner);
      if (!stillMe && rec.meIncluded === "yes") {
        preview = touch({ ...preview, meIncluded: undefined }, "meIncluded");
        patch.meIncluded = null;
      }
    }
    if (await transcriptMoved()) return;
    await recordEdit(preview, patch, shownRev);
    let next: Recording;
    try {
      next = await commitMeta(rec, (cur) => adopt(sameRev(cur), preview, changedKeys(rec, preview)));
    } catch {
      Alert.alert("New transcript arrived", "Check the speakers on the new one.");
      return;
    }
    setRec(next);
    shareNames(next);
    await sendEdits(next);
  }

  /** Re-transcribe with a given number of voices: the names already known
   *  fill the first slots, the rest stay open. */
  async function rerunWith(n: number) {
    // The people known so far become the hint list for the new run, in the
    // slots' own order; set-aside voices are not people. This only sets the
    // hint list: it never renames the voices of the current transcript.
    const isPerson = (x: string) => !/^Speaker \d+$/.test(x) && !/^Other \(/.test(x);
    const known = Array.from(new Set([
      ...rec.speakers.filter(isPerson),
      ...Object.values(rec.speakerLabels ?? {}).filter((l) => l.by === "user" && isPerson(l.name)).map((l) => l.name),
    ])).slice(0, n);
    const speakers = [...known, ...Array.from({ length: Math.max(0, n - known.length) }, (_, i) => `Speaker ${known.length + i + 1}`)];
    const preview = touch({ ...rec, speakers }, "speakers");
    await recordEdit(preview, { speakers });
    const next = await commitMeta(rec, (cur) => adopt(cur, preview, ["speakers"]));
    setRec(next);
    await sendEdits(next);
    if (!(await editsSent())) return;
    await doTranscribe(next);
  }

  async function retryMerge() {
    setBusy("Joining the audio…");
    try { await flow.retryMergeNow(rec.id, await getSettings()); } catch {}
    const cur = await readMeta(rec.id).catch(() => null);
    setBusy("");
    if (!cur) return leaveDeleted();
    setRec(cur);
    if (cur.mergePending) Alert.alert("Not joined yet", cur.mergeError
      ? `${cur.mergeError.reason} The parts are kept on this phone.`
      : "It is tried again by itself when the app opens or syncs. The parts are kept on this phone.");
  }

  async function retrySync() {
    const cur = await commitMeta(rec, (c) => ({ ...c, syncError: undefined }));
    setRec(cur);
    const s = await getSettings();
    await flushUploads(await canUploadNow(s)).catch(() => 0);
    const after = await readMeta(rec.id).catch(() => null);
    if (after) setRec(after);
    if (after?.syncError) Alert.alert("Still refused", friendlyError({ message: after.syncError }));
  }

  /** Accepting the suggested folder files it there and clears the suggestion. */
  async function acceptFolder(folder: string) {
    await changeFolder(folder, undefined, true);
  }

  function confirmDelete() {
    Alert.alert("Delete recording?", rec.base, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          deleting.current = true;
          try {
            await deleteEverywhere(rec);
          } catch (e: any) {
            deleting.current = false;
            Alert.alert("Not deleted", friendlyError(e));
            return;
          }
          navigation.goBack();
        },
      },
    ]);
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#0f1115" }}>
    {/* The play bar stays on screen: it is the slider for the voice lanes and
        the transcript as well as the audio. */}
    {!isRemote ? (
      <View style={{ paddingHorizontal: 16, paddingTop: 4 }}>
        <AudioPlayerBar player={player} levels={rec.levels?.v} />
      </View>
    ) : null}
    <ScrollView style={styles.container}>
      {copied ? <Text style={styles.copiedBanner}>Copied ✓</Text> : null}
      <Text style={styles.title}>{rec.topic || rec.base}</Text>
      <Text style={styles.meta}>
        {[fmtWhen(rec.recordedAt), fmtLength(rec.durationSeconds || rec.audioDurationSec), placeLabel(rec.place), pickedLanguage || (rec.detectedLanguage ? `${rec.detectedLanguage} (detected)` : "")].filter(Boolean).join(" · ")}
      </Text>
      {!done || rec.uploadStatus !== "uploaded" ? (
        <Text style={[styles.meta, { color: pending ? "#fbbf24" : "#9aa0a6" }]}>
          {[done ? "" : pending ? "Transcribing…" : stuck ? "Checking with AssemblyAI" : rec.transcriptStatus === "error" ? "Transcription failed" : "No transcript",
            rec.uploadStatus === "uploaded" && !rec.audioConflict ? "" : rec.audioConflict ? "cloud has other audio" : rec.syncError ? "upload refused" : rec.uploadStatus === "pending" ? "not uploaded yet" : "on this phone only"].filter(Boolean).join(" · ")}
        </Text>
      ) : null}
      {rerunning ? (
        <Text style={[styles.meta, { color: "#fbbf24" }]}>Transcribing again. This is the transcript from before until the new one arrives.</Text>
      ) : null}
      {stuck ? (
        <Text style={[styles.meta, { color: "#fbbf24" }]}>The server lost AssemblyAI's answer to this job, so it may still be running there. "Check with AssemblyAI" looks it up: a job found there carries on, and a new (paid) job starts only if AssemblyAI has none.</Text>
      ) : null}
      {failure ? (
        <Text style={[styles.meta, { color: "#f87171" }]}>{failedRerun ? "The last re-run failed; this is the transcript from before it. " : ""}{failure.text}</Text>
      ) : null}
      {rec.audioGaps ? (
        <Text style={[styles.meta, { color: "#fbbf24" }]}>
          {`${rec.audioGaps} part${rec.audioGaps > 1 ? "s" : ""} of this recording were lost before it was joined, so the audio has ${rec.audioGaps > 1 ? "gaps" : "a gap"} there.`}
        </Text>
      ) : null}
      {rec.audioConflict ? (
        <Text style={[styles.meta, { color: "#f87171" }]}>The cloud already holds different audio under this recording's name, so this phone's audio was not uploaded. Transcripts and links use the cloud's copy. To keep the phone's audio, share it from ⋯ before deleting anything.</Text>
      ) : null}
      {rec.syncError ? (
        <View style={styles.metaCard}>
          <Text style={[styles.meta, { color: "#f87171" }]}>{`The cloud refused to take this recording, so it is only on this phone. ${friendlyError({ message: rec.syncError })}`}</Text>
          <View style={styles.actRow}>
            <TouchableOpacity style={styles.act} onPress={retrySync}>
              <Text style={styles.actTxt}>Try again</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}
      {partialAudio ? (
        <View style={styles.metaCard}>
          <Text style={[styles.meta, { color: "#fbbf24" }]}>
            {rec.mergeLocalPending
              ? "The full recording is in the cloud and plays from there; this phone still has only its first part until the download finishes."
              : "Still joining the parts of this recording. Until then this phone plays and shares only the first part. The parts are kept safe on the phone."}
          </Text>
          {rec.mergePending && rec.mergeError ? (
            <Text style={[styles.meta, { color: rec.mergeError.kind === "waiting" ? "#fbbf24" : "#f87171" }]}>
              {rec.mergeError.kind === "waiting" ? rec.mergeError.reason : `Joining failed${rec.mergeError.attempts > 1 ? ` ${rec.mergeError.attempts} times` : ""}: ${rec.mergeError.reason}`}
            </Text>
          ) : null}
          {rec.mergePending ? (
            <View style={styles.actRow}>
              <TouchableOpacity style={styles.act} onPress={retryMerge} disabled={!!busy}>
                <Text style={styles.actTxt}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : null}
        </View>
      ) : null}
      {refused.length ? (
        <View style={styles.metaCard}>
          <Text style={[styles.meta, { color: "#f87171" }]}>
            {`Not saved in the cloud: the cloud refused ${refused.length === 1 ? "an edit" : `${refused.length} edits`} (${Array.from(new Set(refused.flatMap((x) => x.fields.map((f) => f.replace(/^speakerLabels\./, "voice "))))).join(", ")}). ${friendlyError({ message: refused[0].reason })}`}
          </Text>
          <View style={styles.actRow}>
            {/* Sending again cannot fix a refusal of the edit itself. */}
            {refused.some((x) => !isPermanentRefusal(x.reason)) ? (
              <TouchableOpacity style={styles.act} onPress={async () => {
                await retryRefused(rec.id).catch(() => 0);
                const left = await refusedEdits(rec.id).catch(() => []);
                if (left.length) Alert.alert("Still refused", friendlyError({ message: left[0].reason }));
              }}>
                <Text style={styles.actTxt}>Send again</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity style={styles.act} onPress={async () => {
              try { await discardRefused(rec.id); const cur = await readMeta(rec.id); if (cur) setRec(cur); }
              catch (e: any) { Alert.alert("Could not discard", friendlyError(e)); }
            }}>
              <Text style={styles.actTxt}>Discard (undo on phone)</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {pending ? (
        <View style={styles.metaCard}>
          <Text style={styles.meta}>
            {"Transcribing for "}
            {rec.speakers.length
              ? `${rec.speakers.length} speaker${rec.speakers.length > 1 ? "s" : ""}${
                  rec.speakers.some((n) => !/^Speaker \d+$/.test(n))
                    ? ": " + rec.speakers.map((n) => (/^Speaker \d+$/.test(n) ? "?" : n)).join(", ")
                    : ""
                }`
              : "an unknown number of speakers"}
            {` · ${rec.language && rec.language !== "Auto" ? rec.language : "language auto-detect"}`}
          </Text>
          {respeak ? (
            <>
              <SpeakerSelector count={respeak.length} names={respeak} history={speakerHist} onChange={(_, n) => setRespeak(n)} />
              <View style={styles.actRow}>
                <TouchableOpacity style={styles.act} onPress={() => setRespeak(null)}>
                  <Text style={styles.actTxt}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.act, styles.actPrimary]} onPress={() => restartWithSpeakers(respeak)}>
                  <Text style={styles.actTxt}>Restart with {respeak.length || "auto"}</Text>
                </TouchableOpacity>
              </View>
            </>
          ) : (
            <TouchableOpacity onPress={() => setRespeak(toNames(rec.speakers))}>
              <Text style={[styles.meta, { color: "#60a5fa" }]}>Wrong? Change speakers and restart</Text>
            </TouchableOpacity>
          )}
        </View>
      ) : null}

      {showDetails && (rec.aaiTranscriptId || rec.estCostUsd != null) && (
        <View style={styles.metaCard}>
          {rec.transcribedAt ? (
            <MetaRow
              k="Transcribed"
              v={new Date(rec.transcribedAt).toLocaleString()}
            />
          ) : null}
          {rec.audioDurationSec != null ? (
            <MetaRow
              k="Audio length"
              v={`${Math.round(rec.audioDurationSec / 60)} min (${rec.audioDurationSec}s)`}
            />
          ) : null}
          {rec.estCostUsd != null ? (
            <MetaRow k="Est. cost" v={`$${rec.estCostUsd.toFixed(3)}`} />
          ) : null}
          {rec.aaiTranscriptId ? (
            <MetaRow k="AAI job ID" v={rec.aaiTranscriptId} mono />
          ) : null}
        </View>
      )}

      {busy ? (
        <View style={styles.busy}>
          <ActivityIndicator color="#fff" />
          <Text style={styles.busyTxt}>{busy}</Text>
        </View>
      ) : null}

      {rec.damaged ? (
        <View style={styles.damagedBox}>
          <Text style={styles.damagedTitle}>Interrupted recording</Text>
          <Text style={styles.damagedTxt}>
            The recorder was killed before it could close this file (phone
            restart or flat battery), so the audio is there but the index that
            makes it playable is missing. It won't play or transcribe until
            it's repaired on a computer.
          </Text>
        </View>
      ) : null}

      {isRemote ? (
        <TouchableOpacity style={styles.primary} onPress={downloadFromCloud}>
          <Text style={styles.btnTxt}>⬇ Download from cloud</Text>
        </TouchableOpacity>
      ) : (
        <>
          <View style={styles.actRow}>
            <TouchableOpacity style={[styles.act, !canUseTranscript && styles.actOff]} disabled={!canUseTranscript} onPress={copyTranscript}>
              <Text style={styles.actTxt}>Copy text</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.act, !canUseTranscript && styles.actOff]} disabled={!canUseTranscript} onPress={shareText}>
              <Text style={styles.actTxt}>Share text</Text>
            </TouchableOpacity>
            {!done && !pending && canRetry ? (
              <TouchableOpacity style={[styles.act, styles.actPrimary]} disabled={!!rec.damaged || !!rec.mergePending || !!busy} onPress={() => doTranscribe()}>
                <Text style={styles.actTxt}>{rec.mergePending ? "Finishing audio…" : stuck ? "Check with AssemblyAI" : "Transcribe"}</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity style={styles.act} onPress={() => setMenu(true)}>
              <Text style={styles.actTxt}>⋯</Text>
            </TouchableOpacity>
          </View>
        </>
      )}

      <ReviewCard
        rec={rec}
        utterances={utterances}
        player={player}
        audioReady={!!clipSource}
        onSeek={(ms) => transcriptBox.current?.showAt(ms)}
        editable={!revisionBehind && !!utterances && !pending}
        folderIcon={iconOf(rec.folder === "Inbox" && rec.folderSuggestion ? rec.folderSuggestion.folder : rec.folder, folderIcons)}
        history={speakerHist}
        people={people}
        onSetName={(L, name, personId) => confirmSpeakers([{ letter: L, name, personId }])}
        onRemoveName={removeName}
        onConfirmAll={confirmSpeakers}
        onAcceptFolder={acceptFolder}
        onChangeFolder={() => setShowPlacement(true)}
        onRerun={() => { setRerunN(new Set((utterances ?? []).map((u) => u.speaker)).size || rec.speakers.length || 2); setRerun(true); }}
      />

      <Modal visible={rerun} transparent animationType="fade" onRequestClose={() => setRerun(false)}>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setRerun(false)}>
          <TouchableOpacity activeOpacity={1} style={[styles.sheet, { padding: 18, paddingBottom: 18 + insets.bottom }]}>
            <Text style={styles.sheetTxt}>How many people were speaking? (auto lets the transcriber decide)</Text>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 24, marginVertical: 16 }}>
              <TouchableOpacity style={styles.act} onPress={() => setRerunN((n) => Math.max(0, n - 1))}><Text style={styles.actTxt}>−</Text></TouchableOpacity>
              <Text style={[styles.sheetTxt, { fontSize: 24, fontWeight: "700" }]}>{rerunN === 0 ? "auto" : rerunN}</Text>
              <TouchableOpacity style={styles.act} onPress={() => setRerunN((n) => n + 1)}><Text style={styles.actTxt}>+</Text></TouchableOpacity>
            </View>
            <Text style={styles.meta}>Transcribes the recording again with that many voices (about ${(((rec.audioDurationSec || rec.durationSeconds || 0) / 3600) * 0.12).toFixed(2)}). The new run gets new voices: the names you confirmed are passed on as hints, and you confirm the result once more.</Text>
            <TouchableOpacity style={[styles.act, styles.actPrimary, { marginTop: 14 }]} onPress={() => { setRerun(false); rerunWith(rerunN); }}>
              <Text style={styles.actTxt}>{rerunN === 0 ? "Re-transcribe, detect speakers" : `Re-transcribe with ${rerunN}`}</Text>
            </TouchableOpacity>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {canUseTranscript ? (
        <>
          <Text style={styles.sectionLabel}>Transcript</Text>
          {utterances && utterances.length > 0 ? (
            <TranscriptBox
              ref={transcriptBox}
              utterances={utterances}
              player={player}
              head={(u) => (
                <Text
                    style={[
                      styles.uttSpeaker,
                      { color: colorForLetter(u.speaker) },
                    ]}
                  >
                    {nameOf(u.speaker)}
                    {rec.speakerLabels?.[u.speaker] ? (
                      !settled(rec.speakerLabels[u.speaker]) ? <Text style={styles.uttSrc}> ({SOURCE_WORD[rec.speakerLabels[u.speaker].by]})</Text> : null
                    ) : !/^[A-Z]$/.test(u.speaker) ? <Text style={styles.uttSrc}> (AssemblyAI)</Text> : null}
                    <Text style={styles.uttTime}>
                      {"  "}
                      {tstamp(u.start)}
                    </Text>
                  </Text>
              )}
            />
          ) : (
            <ScrollView style={styles.transcriptBox} nestedScrollEnabled>
              <Text style={styles.transcriptTxt}>{transcript}</Text>
            </ScrollView>
          )}
        </>
      ) : null}

      <Modal visible={menu} transparent animationType="fade" onRequestClose={() => setMenu(false)}>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setMenu(false)}>
          <View style={[styles.sheet, { paddingBottom: 16 + insets.bottom }]}>
            {[
              { t: "Share audio (.m4a)", f: shareAudio },
              canUseTranscript && isFirebaseConfigured && !rec.shareId ? { t: "Publish a public link", f: publish } : null,
              canUseTranscript && isFirebaseConfigured && rec.shareId ? { t: "Update the public link", f: publish } : null,
              done && !pending && !rec.damaged && canRetry ? { t: stuck ? "Check with AssemblyAI" : "Re-transcribe", f: () => doTranscribe() } : null,
              { t: "Change folder", f: () => setShowPlacement(true) },
              { t: `Language: ${pickedLanguage || (rec.detectedLanguage ? `Auto (${rec.detectedLanguage})` : "Auto")} — change…`, f: () => setLangSheet(true) },
              { t: showDetails ? "Hide job details" : "Show job details", f: () => setShowDetails((v) => !v) },
              { t: "Delete recording", f: confirmDelete, danger: true },
            ].filter(Boolean).map((o: any) => (
              <TouchableOpacity key={o.t} style={styles.sheetItem} onPress={() => { setMenu(false); o.f(); }}>
                <Text style={[styles.sheetTxt, o.danger && { color: "#f87171" }]}>{o.t}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      <Modal visible={showPlacement} transparent animationType="fade" onRequestClose={() => setShowPlacement(false)}>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setShowPlacement(false)}>
          <TouchableOpacity activeOpacity={1} style={[styles.sheet, { padding: 16, paddingBottom: 16 + insets.bottom }]}>
            <Text style={[styles.sheetTxt, { fontWeight: "700", marginBottom: 8 }]}>File in</Text>
            <PlacementPicker
              value={{
                folder: rec.folder,
                private: !!rec.private,
                tags: rec.tags ?? [],
              }}
              onChange={async (v) => { const moved = v.folder !== rec.folder; await savePlacement(v); if (moved) setShowPlacement(false); }}
            />
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
      <Modal visible={langSheet} transparent animationType="fade" onRequestClose={() => setLangSheet(false)}>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setLangSheet(false)}>
          <TouchableOpacity activeOpacity={1} style={[styles.sheet, { padding: 16, paddingBottom: 16 + insets.bottom }]}>
            <Text style={[styles.sheetTxt, { fontWeight: "700" }]}>Language</Text>
            <Text style={[styles.meta, { marginBottom: 8 }]}>Only needed when auto-detect got it wrong: it transcribes again in the language you pick.</Text>
      <View style={styles.langRow}>
        {DETAIL_LANGUAGES.map((l) => (
          <TouchableOpacity
            key={l}
            style={[styles.langChip, l === rec.language && styles.langChipOn]}
            onPress={() => { setLangSheet(false); changeLanguage(l); }}
          >
            <Text
              style={[
                styles.langTxt,
                l === rec.language && styles.langTxtOn,
              ]}
            >
              {l}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {!done && !pending ? (
        <SpeakerSelector
          count={rec.speakers.length}
          names={toNames(rec.speakers)}
          history={speakerHist}
          onChange={(_, n) => saveSpeakers(n)}
        />
      ) : null}

      {canUseTranscript && utterances && utterances.length > 0 ? (
        <>
          <Text style={styles.sectionLabel}>Talk time</Text>
          <SpeakerTimeline
            utterances={utterances}
            nameFor={(l) => nameOf(l)}
          />


        </>
      ) : null}

      {canUseTranscript ? (
        <>
          <Text style={styles.sectionLabel}>AI Summary</Text>
          <View style={styles.aiRow}>
            {AI_BUTTONS.map((b) => (
              <TouchableOpacity
                key={b.key}
                style={[styles.aiBtn, presetKey === b.key && styles.aiBtnOn]}
                disabled={summarizing}
                onPress={() => {
                  // Fills the prompt in; you edit it and press Run.
                  setPresetKey(b.key);
                  setSummaryPrompt(b.key === "custom" ? "" : PROMPT_PRESETS.find((x) => x.key === b.key)!.text!);
                  setCustomOpen(true);
                }}
              >
                <Text style={styles.aiIcon}>{b.icon}</Text>
                <Text style={styles.aiTxt}>{b.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          {customOpen ? (
            <>
              <TextInput
                style={[styles.promptInput, { marginTop: 10 }]}
                value={summaryPrompt}
                onChangeText={setSummaryPrompt}
                placeholder="What do you want from this transcript?"
                autoFocus={presetKey === "custom"}
                placeholderTextColor="#6b7280"
                multiline
              />
              <TouchableOpacity style={styles.summarizeBtn} onPress={() => runSummary(summaryPrompt)} disabled={summarizing || !summaryPrompt.trim()}>
                {summarizing ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnTxt}>Run</Text>}
              </TouchableOpacity>
            </>
          ) : null}
          {summary ? (
            <View style={styles.summaryBox}>
              <ScrollView style={styles.summaryScroll} nestedScrollEnabled>
                <Text style={styles.summaryTxt}>{summary}</Text>
              </ScrollView>
              <TouchableOpacity style={styles.copyChip} onPress={copySummary}>
                <Text style={styles.copyChipTxt}>Copy summary</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          {isFirebaseConfigured ? (
            <>
              {rec.shareId ? <Text style={styles.sectionLabel}>Public share link</Text> : null}
              {rec.shareId ? (
                <View style={styles.shareCard}>
                  <Text style={styles.shareUrl} numberOfLines={1}>
                    {shareUrl(rec.shareId)}
                  </Text>
                  <View style={styles.btnRow}>
                    <TouchableOpacity
                      style={[styles.summarizeBtn, styles.flex, { marginTop: 0 }]}
                      onPress={copyShareLink}
                    >
                      <Text style={styles.btnTxt}>Copy link</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.del, styles.flex, { marginTop: 0 }]}
                      onPress={unpublish}
                      disabled={shareBusy}
                    >
                      <Text style={styles.btnTxt}>Unpublish</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : null}
            </>
          ) : null}


        </>
      ) : !isRemote && !done ? (
        <Text style={styles.meta}>No transcript yet.</Text>
      ) : null}

      <View style={{ height: 40 + insets.bottom }} />
    </ScrollView>
    </View>
  );
}

function Badge({
  text,
  color,
  fg,
}: {
  text: string;
  color: string;
  fg: string;
}) {
  return (
    <View style={[styles.badge, { backgroundColor: color }]}>
      <Text style={[styles.badgeTxt, { color: fg }]}>{text}</Text>
    </View>
  );
}

function MetaRow({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <View style={styles.metaRow}>
      <Text style={styles.metaKey}>{k}</Text>
      <Text
        style={[styles.metaVal, mono && styles.metaMono]}
        numberOfLines={1}
        ellipsizeMode="middle"
      >
        {v}
      </Text>
    </View>
  );
}

function LockBtn({
  label,
  enabled,
  onPress,
}: {
  label: string;
  enabled: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={[styles.lock, styles.flex, enabled ? styles.lockOn : styles.lockOff]}
      disabled={!enabled}
      onPress={onPress}
    >
      <Text style={enabled ? styles.btnTxt : styles.lockOffTxt}>
        {enabled ? label : `🔒 ${label}`}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  actRow: { flexDirection: "row", gap: 8, marginTop: 8 },
  act: { backgroundColor: "#23262d", borderRadius: 10, paddingVertical: 9, paddingHorizontal: 12, alignItems: "center" },
  actPrimary: { backgroundColor: "#2f6fd0" },
  actOff: { opacity: 0.4 },
  actTxt: { color: "#e8eaed", fontSize: 13, fontWeight: "600" },
  sheetBack: { flex: 1, backgroundColor: "#000000aa", justifyContent: "flex-end" },
  sheet: { backgroundColor: "#1a1d23", borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 8 },
  sheetItem: { paddingVertical: 16, paddingHorizontal: 20 },
  sheetTxt: { color: "#e8eaed", fontSize: 16 },
  uttSrc: { color: "#7c828a", fontSize: 11, fontWeight: "400" },
  attrBox: { backgroundColor: "#15181d", borderRadius: 10, padding: 12, marginTop: 16 },
  attrTxt: { fontSize: 13, fontWeight: "600" },
  attrLine: { color: "#c9cdd3", fontSize: 13, marginTop: 6 },
  attrBtn: { backgroundColor: "#2f6fd0", borderRadius: 10, padding: 12, alignItems: "center", marginTop: 10 },
  attrBtnTxt: { color: "#fff", fontWeight: "700" },
  attrHint: { color: "#7c828a", fontSize: 11, marginTop: 8 },
  container: { backgroundColor: "#0f1115", flex: 1, paddingHorizontal: 16, paddingTop: 8 },
  langRow: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 },
  langChip: {
    backgroundColor: "#23262d",
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 11,
  },
  langChipOn: { backgroundColor: "#2f6fd0" },
  langTxt: { color: "#c9cdd3", fontSize: 12.5 },
  langTxtOn: { color: "#fff", fontWeight: "700" },
  damagedBox: {
    backgroundColor: "#3a1d1d",
    borderRadius: 12,
    padding: 14,
    marginBottom: 14,
  },
  damagedTitle: { color: "#f28b82", fontSize: 15, fontWeight: "700" },
  damagedTxt: { color: "#e8b4b0", fontSize: 12, marginTop: 6, lineHeight: 17 },
  copiedBanner: {
    color: "#4ade80",
    fontWeight: "700",
    fontSize: 13,
    marginBottom: 6,
  },
  title: { color: "#fff", fontSize: 20, fontWeight: "700" },
  meta: { color: "#9aa0a6", fontSize: 13, marginTop: 6 },
  badges: { flexDirection: "row", gap: 8, marginTop: 10 },
  badge: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 14 },
  badgeTxt: { fontSize: 12, fontWeight: "700" },
  metaCard: {
    backgroundColor: "#1a1d23",
    borderRadius: 12,
    padding: 14,
    marginTop: 12,
    gap: 8,
  },
  metaRow: { flexDirection: "row", justifyContent: "space-between", gap: 12 },
  metaKey: { color: "#6b7280", fontSize: 13 },
  metaVal: { color: "#cdd1d6", fontSize: 13, flexShrink: 1, textAlign: "right" },
  metaMono: { fontFamily: "monospace", fontSize: 11 },
  sectionLabel: {
    color: "#9aa0a6",
    fontSize: 13,
    marginTop: 22,
    marginBottom: 8,
    textTransform: "uppercase",
    letterSpacing: 1,
  },
  promptInput: {
    backgroundColor: "#1a1d23",
    color: "#fff",
    borderRadius: 10,
    padding: 14,
    minHeight: 64,
    textAlignVertical: "top",
  },
  summarizeBtn: {
    backgroundColor: "#3b82f6",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 10,
  },
  aiRow: { flexDirection: "row", gap: 8, marginTop: 8 },
  aiBtn: { flex: 1, backgroundColor: "#1a1d23", borderRadius: 12, paddingVertical: 10, paddingHorizontal: 4, alignItems: "center", gap: 4, borderWidth: 1, borderColor: "#2a2e36" },
  aiBtnOn: { borderColor: "#3b82f6" },
  aiIcon: { fontSize: 20 },
  aiTxt: { color: "#cdd1d6", fontSize: 11, textAlign: "center" },
  summaryBox: {
    backgroundColor: "#16331f",
    borderRadius: 12,
    padding: 14,
    marginTop: 12,
  },
  summaryScroll: { maxHeight: 240 },
  summaryTxt: { color: "#d7f5e1", fontSize: 14, lineHeight: 21 },
  copyChip: {
    backgroundColor: "#1f5132",
    alignSelf: "flex-start",
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 16,
    marginTop: 12,
  },
  copyChipTxt: { color: "#d7f5e1", fontWeight: "700", fontSize: 13 },
  shareCard: { backgroundColor: "#1a1d23", borderRadius: 12, padding: 14 },
  shareUrl: { color: "#60a5fa", fontSize: 13, marginBottom: 12 },
  busy: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 14 },
  busyTxt: { color: "#9aa0a6" },
  btnRow: { flexDirection: "row", gap: 10, marginTop: 18 },
  flex: { flex: 1 },
  lock: { padding: 14, borderRadius: 12, alignItems: "center" },
  lockOn: { backgroundColor: "#3b82f6" },
  lockOff: {
    backgroundColor: "#1a1d23",
    borderWidth: 1,
    borderColor: "#2a2d34",
  },
  lockOffTxt: { color: "#5b6068", fontWeight: "600" },
  primary: {
    backgroundColor: "#3b82f6",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 18,
  },
  secondary: {
    backgroundColor: "#23262d",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 12,
  },
  audioRow: { flexDirection: "row", gap: 10, marginTop: 12 },
  play: {
    width: 50,
    height: 50,
    borderRadius: 25,
    backgroundColor: "#23262d",
    alignItems: "center",
    justifyContent: "center",
  },
  playOn: { backgroundColor: "#3b82f6" },
  playTxt: { color: "#fff", fontSize: 18 },
  audioShare: {
    flex: 1,
    backgroundColor: "#23262d",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  transcribe: {
    backgroundColor: "#3b82f6",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 12,
  },
  transcribeDone: { backgroundColor: "#23262d" },
  transcribeBusy: { backgroundColor: "#3a2f12" },
  btnTxt: { color: "#fff", fontWeight: "700" },
  del: {
    backgroundColor: "#7f1d1d",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 28,
  },
  transcriptBox: {
    backgroundColor: "#1a1d23",
    borderRadius: 12,
    padding: 14,
    marginTop: 18,
    maxHeight: 380,
  },
  transcriptTxt: { color: "#cdd1d6", fontSize: 14, lineHeight: 21 },
  uttRow: { marginBottom: 14 },
  uttSpeaker: { fontSize: 14, fontWeight: "700" },
  uttTime: { color: "#6b7280", fontSize: 12, fontWeight: "400" },
  uttText: { color: "#cdd1d6", fontSize: 14, lineHeight: 21, marginTop: 2 },
});
