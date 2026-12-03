import { INBOX, Recording, Settings } from "./types";
import { 
  audioPath,
  transcriptPath,
  aaiJsonPath,
  listRecordings,
  renameRecording,
  saveNewRecording,
  writeMeta,
  writeTranscript,
  writeAaiJson,
  commitMeta,
  deleteRecording,
readMeta } from "./recordings";
import { rememberSpeakers, rememberFolder } from "./storage";
import {
  transcribe,
  transcribeFromUrl,
  inferTopic,
  inferSpeakerMap,
  renderTranscript,
  AAI_RATE_PER_HOUR,
  TranscribeResult,
} from "./transcription";
import { canUploadNow } from "./network";
import { mergeNewest } from "./attribution";
import { moveToFolder } from "./recordings";
import { alwaysPrivate } from "./placement";
import {
  isFirebaseConfigured,
  isSignedIn,
  uploadRecording,
  uploadToPath,
  downloadRemoteFile,
  deleteRemoteRecording,
  downloadUrlForPath,
  remoteObjectPath,
  fetchRemoteMeta,
  listRemote,
  type RemoteEntry,
  liveSegmentPath,
  uploadDebugLog,
} from "./firebase";
import { notify } from "./notifications";
import { clearPending } from "./pendingTake";
import { isCanonical, createRemote, uploadAudioOnce, retranscribeRemote, mergeAudioSegments, isNotFound, deleteRemote, beginUpload, endUpload, uploadInFlight } from "./cloud";
import { dropQueued } from "./outbox";
import { friendlyError } from "./errors";
import { remoteCanonicalPath } from "./firebase";
import { logEvent, getLogText } from "./log";
import { isPlayable } from "./mp4";
import * as FileSystem from "expo-file-system/legacy";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Only one log upload at a time, with at most one more queued behind it: the
// local temp file and the remote object are both single fixed paths, so two
// overlapping uploads can interleave and land an older snapshot last.
let logFlushInFlight = false;
let logFlushQueued = false;

/**
 * Pushes the local log buffer to the cloud so recent events are pullable.
 * logEvent already persists every line to AsyncStorage, so this is about
 * remote visibility, not durability — the device keeps its copy either way.
 * Exported because the recorder flushes at each segment boundary, which is
 * what makes a take readable from here while it is still running.
 *
 * Honours the cellular-upload setting: this now runs every few minutes during
 * a recording, and the whole rolling log goes up each time.
 */
export async function flushLog(settings?: Settings): Promise<void> {
  if (logFlushInFlight) {
    logFlushQueued = true;
    return;
  }
  logFlushInFlight = true;
  try {
    if (!settings || (await canUploadNow(settings))) {
      await uploadDebugLog(await getLogText());
    }
  } catch {
    /* best-effort */
  } finally {
    logFlushInFlight = false;
    if (logFlushQueued) {
      logFlushQueued = false;
      void flushLog(settings);
    }
  }
}

// Ids of recordings whose transcription is running right now, so the
// foreground/launch retry never double-transcribes one that's already in flight.
const activeTranscriptions = new Set<string>();
let retryInFlight = false;

// Set while the recorder is running. The in-progress take lives in the cache
// directory like any other, so the cache tools must not offer to delete it.
let recording = false;
export function setRecordingInProgress(v: boolean): void {
  recording = v;
}
export function isRecordingInProgress(): boolean {
  return recording;
}
// "error" recordings retried at most once per app session (avoid loops on a
// genuinely bad file), unlike "pending" which retries every foreground.
const erroredRetried = new Set<string>();

/**
 * Transcribes a recording, preferring to let AssemblyAI fetch the audio straight
 * from its cloud URL (no giant phone→AAI re-upload, which corrupted large files).
 * Falls back to uploading the local file when it isn't in the cloud.
 */
async function runTranscribe(
  rec: Recording,
  settings: Settings
): Promise<TranscribeResult> {
  if (isFirebaseConfigured && isSignedIn()) {
    try {
      const url = await downloadUrlForPath(remoteObjectPath(rec, "m4a"));
      return await transcribeFromUrl(url, rec, settings);
    } catch (e: any) {
      logEvent(`cloud-url transcribe unavailable, using local: ${String(e?.message ?? e)}`);
    }
  }
  return transcribe(audioPath(rec), rec, settings);
}

function speakersLabel(speakers: string[]): string {
  if (speakers.length === 0) return "notes";
  const named = speakers.filter((s) => !/^Speaker \d+$/.test(s));
  if (named.length >= 1 && named.length <= 2) return named.join(" & ");
  return `${speakers.length} speakers`;
}

function sanitize(s: string): string {
  return s.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim();
}

function stampNow(fields: string[]): Record<string, string> {
  const at = new Date().toISOString();
  return Object.fromEntries(fields.map((f) => [f, at]));
}

function buildBase(
  recordedAt: string,
  speakers: string[],
  topic: string
): string {
  // The local day: a take just after local midnight is named for that day,
  // not the UTC one before it. Only the name; the id stays the UTC instant.
  const d = new Date(recordedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = isNaN(d.getTime())
    ? recordedAt.slice(0, 10)
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return sanitize(`${date} ${speakersLabel(speakers)} - ${topic || "untitled"}`);
}

async function tryUpload(
  r: Recording,
  settings: Settings,
  opts?: { skipAudio?: boolean }
): Promise<Recording> {
  if (!isFirebaseConfigured) return { ...r, uploadStatus: "skipped" };
  if (!isSignedIn()) return { ...r, uploadStatus: "pending" };
  if (!(await canUploadNow(settings))) return { ...r, uploadStatus: "pending" };
  // A take whose cloud merge has not landed has only its first segment on
  // disk. That must never become the recording's audio object: canonical
  // audio is create-only, so a wrong first write blocks the real merge.
  if (r.mergePending) opts = { ...(opts ?? {}), skipAudio: true };
  if (await isCanonical()) {
    // Document first (idempotent), then the audio once. Nothing else goes up:
    // the server owns metadata and transcripts.
    // One upload per recording at a time: the foreground and background
    // flushes would otherwise push the same file in parallel.
    if (!beginUpload(r.id)) return { ...r, uploadStatus: "pending" };
    try {
      if (!r.remoteCreated) await createRemoteOnce(r);
      r = { ...r, remoteCreated: true };
      if (opts?.skipAudio) return { ...r, uploadStatus: "uploaded" };
      const res = await uploadAudioOnce(r);
      if (res === "conflict") return { ...r, uploadStatus: "skipped", audioConflict: true };
      return { ...r, uploadStatus: "uploaded", mergedInCloud: true };
    } catch (e: any) {
      logEvent(`upload (canonical) ${r.id}: ${String(e?.message ?? e)}`);
      return { ...r, uploadStatus: "pending" };
    } finally {
      endUpload(r.id);
    }
  }
  try {
    await uploadRecording(r, opts);
    return { ...r, uploadStatus: "uploaded" };
  } catch {
    return { ...r, uploadStatus: "pending" };
  }
}

/** The fields an upload attempt owns, applied to the sidecar as it is now. */
function owned(up: Recording): Partial<Recording> {
  return {
    uploadStatus: up.uploadStatus,
    ...(up.remoteCreated ? { remoteCreated: true } : {}),
    ...(up.mergedInCloud ? { mergedInCloud: true } : {}),
    ...(up.audioConflict ? { audioConflict: true } : {}),
  };
}

/** Where a merge of live segments lands: the recording's own audio object. */
async function mergeDest(r: Recording): Promise<string> {
  return (await isCanonical()) ? remoteCanonicalPath(r.id, "audio.m4a") : remoteObjectPath(r, "m4a");
}

export type StopArgs = {
  /** When the take began. Absent for an ordinary stop (= now); a take saved
   *  after the app died passes its real start. */
  recordedAt?: string;
  /** Where the take started, when a fix was available. */
  place?: Recording["place"];
  note?: string;
  inputName?: string;
  /** Answered on the record screen. Absent only on builds that predate it. */
  meIncluded?: "yes" | "no";
  cacheUri: string;
  durationSeconds: number;
  plannedDurationHours: number;
  speakers: string[];
  folder: string;
  language: string;
  settings: Settings;
  // Filing hints for the archive. Optional — omitted, nothing changes.
  private?: boolean;
  tags?: string[];
  /** The file was never finalised (the recorder was killed): keep it, but
   *  neither transcribe nor upload it. */
  damaged?: boolean;
};

export async function processStop(args: StopArgs): Promise<Recording> {
  const recordedAt = args.recordedAt ?? new Date().toISOString();
  const id = recordedAt;
  await rememberSpeakers(
    args.speakers.filter((s) => !/^Speaker \d+$/.test(s))
  );
  await rememberFolder(args.folder);

  let srcSize = 0;
  try {
    const i = await FileSystem.getInfoAsync(args.cacheUri);
    if (i.exists) srcSize = i.size ?? 0;
  } catch {}
  logEvent(`processStop begin dur=${args.durationSeconds}s cacheSize=${srcSize}`);

  const provisionalBase = buildBase(recordedAt, args.speakers, "untitled");
  let rec = await saveNewRecording(
    args.cacheUri,
    provisionalBase,
    {
      id,
      recordedAt,
      durationSeconds: args.durationSeconds,
      plannedDurationHours: args.plannedDurationHours,
      speakers: args.speakers,
      language: args.language,
      transcriptStatus: "none",
      // A damaged file must not take the recording's create-only audio slot:
      // a repaired file could never replace it.
      uploadStatus: args.damaged ? "skipped" : "pending",
      ...(args.damaged ? { damaged: true } : {}),
      private: !!args.private || alwaysPrivate(args.folder),
      tags: args.tags,
      place: args.place,
      note: args.note?.trim() || undefined,
      inputName: args.inputName,
      meIncluded: args.meIncluded,
      // Everything set at record time is a phone edit as of now, so a later
      // Mac batch can tell whether it is older or newer than this.
      fieldsUpdatedAt: stampNow(["folder", "speakers", "meIncluded", "tags", "private", "note"]),
      owner:
        args.settings.ownerName.trim() && args.settings.ownerBio.trim()
          ? {
              name: args.settings.ownerName.trim(),
              bio: args.settings.ownerBio.trim(),
            }
          : undefined,
    },
    args.folder,
    true
  );
  logEvent(`saved local ${rec.base}${args.damaged ? " (damaged: not finalised)" : ""}`);
  // The audio is in the library now; a relaunch must not save it twice.
  // By start time too: a recovery may have found the file already moved.
  await clearPending(args.cacheUri);
  if (args.recordedAt) await clearPending(args.recordedAt);
  if (args.damaged) {
    await notify(
      "Interrupted recording kept",
      `${rec.base}: the recorder was stopped before it could finish the file, so it can't be played or transcribed yet. It stays on the phone and was not uploaded.`
    );
    await flushLog();
    return rec;
  }
  await notify("Recording saved", `${rec.base} (${rec.folder})`);

  const cloudMode = isFirebaseConfigured && isSignedIn();

  // Signed out on a phone that has seen canonical: the server will
  // transcribe this once it is uploaded, so the phone spends nothing on a
  // speaker-less on-device run. flushUploads sends it after sign-in.
  if (!cloudMode && isFirebaseConfigured && (await isCanonical())) {
    logEvent(`processStop done (signed out): kept on the phone, uploads and transcribes after sign-in`);
    await notify("Saved on this phone — not signed in", `${rec.base}: sign in (Settings) and it uploads and is transcribed with speakers.`);
    await flushLog();
    return rec;
  }

  // Cloud mode: upload with "pending" and let the backend transcribe with the
  // screen off. pullCloudTranscripts brings the finished transcript back — no
  // on-device AAI call that would stall while the app is backgrounded.
  if (cloudMode) {
    rec = { ...rec, transcriptStatus: "pending" };
    await writeMeta(rec);
    const up = await tryUpload(rec, args.settings);
    rec = await commitMeta(rec, (cur) => ({ ...cur, ...owned(up) }));
    await notify(
      rec.uploadStatus === "uploaded"
        ? "Uploaded — transcribing on the server…"
        : "Saved — will transcribe once uploaded",
      rec.base
    );
    logEvent(`processStop done (cloud) upload=${rec.uploadStatus} transcript=pending`);
    await flushLog();
    return rec;
  }

  // Offline / not signed in: transcribe on-device (existing path).
  const eligible = !!args.settings.assemblyAiKey;
  if (eligible) {
    rec = { ...rec, transcriptStatus: "pending" };
    await writeMeta(rec);
    await notify("Transcribing…", rec.base);
    activeTranscriptions.add(id);
    try {
      const {
        text,
        transcriptId,
        audioDurationSec,
        utterances,
        speakerMap: identified,
        detectedLanguage,
      } = await runTranscribe(rec, args.settings);
      // AssemblyAI reads the whole transcript for this; our own pass only sees a
      // sample, so it's the fallback for when identification returns nothing.
      const speakerMap =
        identified ??
        (await inferSpeakerMap(utterances, args.speakers, args.settings));
      const rendered = speakerMap
        ? renderTranscript(utterances, args.speakers, speakerMap)
        : text;
      await writeTranscript(rec, rendered);
      await writeAaiJson(rec, utterances);
      const topic = await inferTopic(rendered, args.settings);
      rec = {
        ...rec,
        topic,
        speakerMap,
        // Record what it actually was, so the archive doesn't keep saying "Auto".
        language: detectedLanguage ?? rec.language,
        transcriptStatus: "done",
        aaiTranscriptId: transcriptId,
        audioDurationSec,
        transcribedAt: new Date().toISOString(),
        estCostUsd: (audioDurationSec / 3600) * AAI_RATE_PER_HOUR,
      };
      const finalBase = buildBase(recordedAt, args.speakers, topic);
      if (finalBase !== rec.base) rec = await renameRecording(rec, finalBase);
      else await writeMeta(rec);
      await notify("Transcript ready", rec.base);
    } catch (e: any) {
      rec = { ...rec, transcriptStatus: "error" };
      await writeMeta(rec);
      await notify("Transcription failed", String(e?.message ?? e));
    } finally {
      activeTranscriptions.delete(id);
    }
  }

  const up2 = await tryUpload(rec, args.settings);
  rec = await commitMeta(rec, (cur) => ({ ...cur, ...owned(up2) }));
  logEvent(`processStop done upload=${rec.uploadStatus} transcript=${rec.transcriptStatus}`);
  await flushLog();
  return rec;
}

export async function transcribeExisting(
  rec: Recording,
  settings: Settings
): Promise<Recording> {
  if (await isCanonical()) {
    // Not on the server yet: uploading it is what starts the transcription.
    if (!rec.remoteCreated || (!rec.mergedInCloud && rec.uploadStatus !== "uploaded")) return sendToServer(rec, settings);
    // The server re-runs it against the audio it holds; the listener brings
    // the result down. Nothing is transcribed on the phone.
    try {
      await retranscribeRemote(rec.id);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      logEvent(`retranscribe ${rec.id}: the server has no document, creating and uploading it`);
      const r = await commitMeta(rec, (cur) => ({ ...cur, remoteCreated: false, pendingOp: undefined,
        ...(cur.mergedInCloud ? {} : { uploadStatus: "pending" as const }) }));
      return sendToServer(r, settings);
    }
    return commitMeta(rec, (cur) => ({ ...cur, transcriptStatus: "pending" }));
  }
  activeTranscriptions.add(rec.id);
  const oldBase = rec.base;
  try {
    let r: Recording = { ...rec, transcriptStatus: "pending" };
    await writeMeta(r);
    const {
      text,
      transcriptId,
      audioDurationSec,
      utterances,
      speakerMap: identified,
      detectedLanguage,
    } = await runTranscribe(r, settings);
    const speakerMap =
      identified ?? (await inferSpeakerMap(utterances, r.speakers, settings));
    const rendered = speakerMap
      ? renderTranscript(utterances, r.speakers, speakerMap)
      : text;
    await writeTranscript(r, rendered);
    await writeAaiJson(r, utterances);
    const topic = await inferTopic(rendered, settings);
    r = {
      ...r,
      topic,
      speakerMap: speakerMap ?? r.speakerMap,
      language: detectedLanguage ?? r.language,
      transcriptStatus: "done",
      aaiTranscriptId: transcriptId,
      audioDurationSec,
      transcribedAt: new Date().toISOString(),
      estCostUsd: (audioDurationSec / 3600) * AAI_RATE_PER_HOUR,
    };
    const finalBase = buildBase(r.recordedAt, r.speakers, topic);
    if (finalBase !== r.base) r = await renameRecording(r, finalBase);
    else await writeMeta(r);
    r = await tryUpload(r, settings);
    await writeMeta(r);
    // The recording was already in the cloud under its old name; drop that copy
    // so a re-transcribe rename doesn't leave a stale duplicate behind.
    if (oldBase !== r.base && isFirebaseConfigured && isSignedIn()) {
      try {
        await deleteRemoteRecording({ ...r, base: oldBase });
      } catch {}
    }
    await notify("Transcript ready", r.base);
    return r;
  } finally {
    activeTranscriptions.delete(rec.id);
  }
}

export type LiveStopArgs = {
  /** When the take began. Absent for an import (= now). */
  recordedAt?: string;
  /** Where the take started, when a fix was available. */
  place?: Recording["place"];
  note?: string;
  inputName?: string;
  /** Answered on the record screen. Absent only on builds that predate it. */
  meIncluded?: "yes" | "no";
  segmentUris: string[]; // local segment files, in order
  /** Segments recorded but absent from segmentUris: a chunk whose file could
   *  not be kept, or a hole recovery found. Stamped as audioGaps. The upload
   *  renumbers segmentUris 0..n-1, so after this point nothing — the server's
   *  merge included — can see that anything is missing. */
  lostSegments?: number;
  liveText: string; // assembled plain-text transcript (no speakers)
  durationSeconds: number;
  speakers: string[];
  folder: string;
  language: string;
  settings: Settings;
  private?: boolean;
  tags?: string[];
  shareId?: string; // if live-shared, carry it onto the saved recording
  /** Provisional name before a topic exists. Chunked normal takes are not
   *  "live notes" — they just share this save path. */
  provisionalTopic?: string;
  // Hand the merged file to the backend for transcription (a chunked normal
  // take). Only set once the merge lands — otherwise the server would
  // transcribe the placeholder first chunk.
  transcribeAfterMerge?: boolean;
};

/**
 * Saves a live (segmented) recording: merges segment audio in the cloud into one
 * file, stores the assembled transcript. Falls back to the first segment if the
 * merge can't run (signed out / offline). The merged file can be re-transcribed
 * later for accurate cross-segment diarization.
 */
export async function processStopLive(args: LiveStopArgs): Promise<Recording> {
  const recordedAt = args.recordedAt ?? new Date().toISOString();
  const id = recordedAt;
  activeMerges.add(id);
  try {
    return await stopLive(args, recordedAt, id);
  } finally {
    activeMerges.delete(id);
  }
}

// Takes whose first merge is running in processStopLive right now. A retry
// started meanwhile (Sync, the background task) would find their segments not
// yet uploaded and push them all a second time.
const activeMerges = new Set<string>();

/** An error whose message is meant for the owner, shown as is. */
const PlainError = (msg: string) => Object.assign(new Error(msg), { plain: true });
export const isPlainError = (e: any) => !!e && e.plain === true;

/**
 * Canonical: a recording the server does not have is transcribed by sending
 * it — the document, then the audio, whose arrival starts the server's run.
 * Returns the recording with uploadStatus "pending" when the upload has to
 * wait (offline, or a network the settings do not allow).
 */
async function sendToServer(rec: Recording, settings: Settings): Promise<Recording> {
  if (rec.damaged) throw PlainError("This recording's file was never finished, so it can't be uploaded or transcribed.");
  if (!isFirebaseConfigured || !isSignedIn()) {
    throw PlainError("Not signed in. This recording is only on this phone. Sign in under Settings: it then uploads by itself and the server transcribes it with speakers.");
  }
  if (rec.mergePending) {
    // Its audio is still in pieces; joining them starts the transcription.
    retryPendingMerges(settings).catch(() => {});
    return rec;
  }
  // A cloud-merged take's local file may be only its first segment.
  const up = await tryUpload(rec, settings, { skipAudio: !!rec.mergedInCloud });
  const r = await commitMeta(rec, (cur) => ({ ...cur, ...owned(up),
    ...(up.remoteCreated && cur.transcriptStatus === "done" && !cur.transcriptRevision ? { deviceTranscript: true } : {}),
    ...(up.uploadStatus === "uploaded" ? { transcriptStatus: "pending" as const } : {}) }));
  logEvent(`transcribe ${rec.id}: sent to the server, upload=${r.uploadStatus}`);
  return r;
}

/**
 * Deletes on the server first under canonical: the tombstone is the record,
 * and a phone-only delete comes back with the next snapshot. Refused (a
 * PlainError, nothing deleted) when the server may hold it and cannot be
 * reached. remoteOnly: no local entry to remove.
 */
export async function deleteEverywhere(r: Recording, remoteOnly = false): Promise<void> {
  const signed = isFirebaseConfigured && isSignedIn();
  if (await isCanonical()) {
    // An upload running now may create the server copy after this check, and
    // the caller's copy of the record may predate it: decide on fresh state.
    if (uploadInFlight.has(r.id)) throw PlainError("This recording is uploading right now. Wait a moment, then delete again.");
    if (!remoteOnly) r = (await readMeta(r.id).catch(() => null)) ?? r;
    const onServer = !!r.remoteCreated || !!r.mergedInCloud || r.uploadStatus === "uploaded";
    if (onServer) {
      if (!signed) throw PlainError("Not signed in, so nothing was deleted: the server still has this recording and would bring it back. Sign in (Settings), then delete again.");
      try {
        await deleteRemote(r.id);
      } catch (e: any) {
        if (!isNotFound(e)) throw PlainError(`Nothing was deleted: the server could not be reached (${friendlyError(e)}). Try again when online.`);
      }
    }
  } else if (signed) {
    await deleteRemoteRecording(r).catch(() => {});
  }
  // Queued edits for it can no longer be delivered; see dropQueued. After the
  // server delete, so a refused delete above leaves them queued.
  await dropQueued(r.id).catch(() => {});
  if (!remoteOnly) await deleteRecording(r);
}

/** createRemote is idempotent (opId), so one retry costs nothing. */
async function createRemoteOnce(r: Recording): Promise<void> {
  try {
    await createRemote(r, `create:${r.id}`);
  } catch (e: any) {
    logEvent(`createRemote failed (${e?.code ?? "?"}: ${String(e?.message ?? e)}), retrying once`);
    await createRemote(r, `create:${r.id}`);
  }
}

/**
 * Replaces the phone's copy with the merged file, then drops the segments.
 * False when it has to wait (a network the settings do not allow, too little
 * space, a recent failure) or the download failed or did not come back as
 * audio: downloadAsync writes an error page to the destination just as
 * readily. Downloaded next to the library file and renamed over it, so it
 * needs the merged size free once, not twice.
 */
async function fetchMergedLocal(r: Recording, settings: Settings, segments?: string[]): Promise<boolean> {
  const key = `dl:${r.id}`;
  if (waiting((await readBackoff())[key])) return false;
  if (!(await canUploadNow(settings))) {
    logEvent(`merged download for ${r.base} waits for an allowed network`);
    return false;
  }
  const dest = audioPath(r);
  const tmp = `${dest}.download`;
  try {
    // The segments stay until the merged file is verified, so the room it
    // needs is about their total, beside them.
    let need = 50e6;
    for (const uri of segments ?? []) {
      const i = await FileSystem.getInfoAsync(uri);
      if (i.exists) need += i.size ?? 0;
    }
    const free = await FileSystem.getFreeDiskStorageAsync().catch(() => Number.MAX_SAFE_INTEGER);
    if (free < need) {
      logEvent(`merged download for ${r.base} needs ~${Math.round(need / 1e6)} MB, ${Math.round(free / 1e6)} MB free; not downloading`);
      return false;
    }
    if (!(await downloadRemoteFile(await mergeDest(r), tmp))) throw new Error("download failed");
    const info = await FileSystem.getInfoAsync(tmp);
    const size = info.exists ? info.size ?? 0 : 0;
    if (!size || !(await isPlayable(tmp, size))) throw new Error(`not audio (${size} bytes)`);
    await FileSystem.moveAsync({ from: tmp, to: dest });
    for (const uri of segments ?? []) {
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    }
    await setBackoff(key, null);
    return true;
  } catch (e: any) {
    // Each try can cost the whole file in data: space them out.
    const n = ((await readBackoff())[key]?.n ?? 0) + 1;
    await setBackoff(key, { n, at: Date.now() });
    logEvent(`merged download for ${r.base} failed (${n}), keeping the local copy: ${String(e?.message ?? e)}`);
    return false;
  } finally {
    await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
  }
}

async function stopLive(args: LiveStopArgs, recordedAt: string, id: string): Promise<Recording> {
  await rememberSpeakers(
    args.speakers.filter((s) => !/^Speaker \d+$/.test(s))
  );
  await rememberFolder(args.folder);
  const base = buildBase(recordedAt, args.speakers, args.provisionalTopic ?? "live notes");
  logEvent(
    `live stop id=${id} segments=${args.segmentUris.length} dur=${args.durationSeconds}s signed=${isSignedIn()}`
  );

  const signedMulti =
    isFirebaseConfigured && isSignedIn() && args.segmentUris.length > 1;
  // Uploading every segment is the take's whole size in data: on a network
  // the settings do not allow it waits for retryPendingMerges.
  const cloudMerge = signedMulti && (await canUploadNow(args.settings));
  const hasTranscript = !!args.liveText.trim();

  // Save FIRST, from the first segment. Uploading 200+ segments and waiting on
  // the cloud merge takes minutes, and doing that before the save meant an app
  // kill anywhere in there lost the entire recording — no library entry, no
  // transcript, just orphaned segments in the cache. Now the entry always
  // exists and the audio is upgraded in place once the merge lands.
  let rec = await saveNewRecording(
    args.segmentUris[0],
    base,
    {
      id,
      recordedAt,
      durationSeconds: args.durationSeconds,
      plannedDurationHours: 0,
      speakers: args.speakers,
      language: args.language,
      // live = rough plain text; "error" status nudges a re-transcribe for
      // accurate diarized speakers from the merged file.
      transcriptStatus: hasTranscript ? "done" : "none",
      uploadStatus: "pending",
      private: !!args.private || alwaysPrivate(args.folder),
      tags: args.tags,
      place: args.place,
      note: args.note?.trim() || undefined,
      inputName: args.inputName,
      meIncluded: args.meIncluded,
      // Everything set at record time is a phone edit as of now, so a later
      // Mac batch can tell whether it is older or newer than this.
      fieldsUpdatedAt: stampNow(["folder", "speakers", "meIncluded", "tags", "private", "note"]),
      owner:
        args.settings.ownerName.trim() && args.settings.ownerBio.trim()
          ? {
              name: args.settings.ownerName.trim(),
              bio: args.settings.ownerBio.trim(),
            }
          : undefined,
      shareId: args.shareId,
      ...(args.lostSegments ? { audioGaps: args.lostSegments } : {}),
      // The marker is about the audio, not about the connection: every
      // multi-segment take carries it until a merge lands, so a signed-out
      // save still keeps its segments and retryPendingMerges finishes it
      // after sign-in. Only the merge attempt itself needs the cloud.
      mergePending: args.segmentUris.length > 1
        ? { id, count: args.segmentUris.length, segments: args.segmentUris }
        : undefined,
    },
    args.folder
  );

  // The take is in the library now; a relaunch must not save it twice.
  await clearPending(recordedAt);
  // A one-segment take has nothing to merge: the library copy is the audio.
  if (args.segmentUris.length === 1) {
    await FileSystem.deleteAsync(args.segmentUris[0], { idempotent: true }).catch(() => {});
  }

  if (hasTranscript) {
    await writeTranscript(rec, args.liveText);
    await writeMeta(rec);
  }
  if (signedMulti && !cloudMerge) {
    logEvent(`live stop ${id}: segment upload waits for an allowed network`);
    rec = await noteMerge(rec, waitingForNetwork(args.settings));
  }

  // Set once the merged audio is in its final place in the cloud, so the
  // upload below leaves it alone.
  let mergedToCloud = false;
  if (cloudMerge) {
    // Which step failed, for the log: a createRemote timeout and a merge
    // failure used to read as the same "merge ERROR".
    let step = "segment upload";
    try {
      // The segments ARE the audio — once uploaded they're safe in the cloud
      // even if the merge itself fails.
      const remote: string[] = [];
      for (let i = 0; i < args.segmentUris.length; i++) {
        const p = liveSegmentPath(id, i);
        await uploadToPath(args.segmentUris[i], p);
        remote.push(p);
      }
      logEvent(`uploaded ${remote.length} segments, merging…`);
      rec = await commitMeta(rec, (cur) => (cur.mergePending ? { ...cur, mergePending: { ...cur.mergePending, uploaded: true } } : cur));
      if (await isCanonical()) {
        step = "createRemote";
        // The document must exist before its audio object: the server's
        // audio-finalize handler adopts a stub otherwise, but the fields set
        // at record time would only arrive with the create.
        await createRemoteOnce(rec);
        rec = await commitMeta(rec, (cur) => ({ ...cur, remoteCreated: true }));
      }
      step = "mergeAudio";
      // Merge straight to the recording's own object. The merged audio is then
      // complete in the cloud the moment the call returns, so transcription no
      // longer waits on the round trip back down to this phone — that download
      // is only for local playback, and failing it used to strand the whole
      // recording at transcriptStatus "none".
      await mergeAudioSegments(remote, await mergeDest(rec));
      mergedToCloud = true;
      const canonical = await isCanonical();
      await setBackoff(id, null);
      rec = await commitMeta(rec, (cur) => ({
        ...cur, mergePending: undefined, mergeError: undefined, mergedInCloud: true,
        // Until the download below succeeds the phone holds only the first
        // segment; this is what lets a later run finish the job.
        mergeLocalPending: { id, segments: args.segmentUris },
        // Canonical: the document and its audio both exist now. Left
        // "pending", a kill before the upload step below would have the
        // upload sweep push the first segment at the create-only object.
        ...(canonical ? { uploadStatus: "uploaded" as const } : {}),
        transcriptStatus: args.transcribeAfterMerge && cur.transcriptStatus === "none" ? "pending" : cur.transcriptStatus,
      }));
      step = "download";
      if (await fetchMergedLocal(rec, args.settings, args.segmentUris)) {
        rec = await commitMeta(rec, (cur) => ({ ...cur, mergeLocalPending: undefined }));
        logEvent("merge ok, downloaded merged file");
      } else {
        // Cloud copy is complete and queued for transcription; only the local
        // playback copy is missing, so keep the segments to rebuild it from.
        logEvent("merge ok in cloud, local download failed");
      }
    } catch (e: any) {
      // Recoverable: retryPendingMerges finishes this on the next launch.
      logEvent(`${step} ERROR (${e?.code ?? "?"}) → ${mergedToCloud ? "local copy pending" : "mergePending"}: ${String(e?.message ?? e)}`);
      if (!mergedToCloud) {
        rec = await noteMergeFailure(rec, step, e);
      }
    }
  }

  const upLive = await tryUpload(rec, args.settings, { skipAudio: mergedToCloud });
  rec = await commitMeta(rec, (cur) => ({ ...cur, ...owned(upLive) }));
  await notify(
    rec.mergePending ? "Saved — finishing audio…" : "Live recording saved",
    rec.base
  );
  await flushLog();
  return rec;
}

// A take whose merge fails is retried with growing gaps, per take and across
// launches, and never given up: the old fixed cap of three re-uploads counted
// failures that sent nothing and left the take "finishing audio" for good.
// Only segments the cloud lacks are uploaded again.
const BACKOFF_KEY = "mergeBackoff.v1";
const BACKOFF_BASE_MS = 15 * 60 * 1000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
type Backoff = { n: number; at: number };
let mergeRetryInFlight = false;

async function readBackoff(): Promise<Record<string, Backoff>> {
  try {
    return JSON.parse((await AsyncStorage.getItem(BACKOFF_KEY)) || "{}");
  } catch {
    return {};
  }
}
async function setBackoff(key: string, b: Backoff | null): Promise<void> {
  try {
    const all = await readBackoff();
    if (b) all[key] = b;
    else if (key in all) delete all[key];
    else return;
    await AsyncStorage.setItem(BACKOFF_KEY, JSON.stringify(all));
  } catch {}
}
/** Still inside the gap after the last failure. A clock set back ends it. */
function waiting(b?: Backoff): boolean {
  if (!b?.n) return false;
  const since = Date.now() - b.at;
  return since >= 0 && since < Math.min(BACKOFF_BASE_MS * 2 ** (b.n - 1), BACKOFF_MAX_MS);
}

const STEP_LABEL: Record<string, string> = {
  "segment upload": "Uploading the pieces",
  "segment re-upload": "Uploading the missing pieces",
  createRemote: "Creating the recording on the server",
  mergeAudio: "Joining the audio on the server",
  "mergeAudio (after re-upload)": "Joining the audio on the server",
};

/** Says on the sidecar why the take is still in pieces, for the screens. */
async function noteMerge(r: Recording, m: NonNullable<Recording["mergeError"]>): Promise<Recording> {
  return commitMeta(r, (cur) => (cur.mergePending ? { ...cur, mergeError: m } : cur)).catch(() => r);
}

/** A failed merge attempt: the next waits longer, and the reason is kept. */
async function noteMergeFailure(r: Recording, step: string, e: any): Promise<Recording> {
  const n = ((await readBackoff())[r.id]?.n ?? 0) + 1;
  await setBackoff(r.id, { n, at: Date.now() });
  const msg = String(e?.message ?? e);
  return noteMerge(r, {
    kind: "failed",
    reason: isPlainError(e) ? msg : `${STEP_LABEL[step] ?? step} failed: ${msg}`,
    step,
    code: e?.code ? String(e.code) : undefined,
    attempts: n,
    at: new Date().toISOString(),
  });
}

const waitingForNetwork = (s: Settings): NonNullable<Recording["mergeError"]> => ({
  kind: "waiting",
  reason: s.uploadOnCellular
    ? "Waiting for a connection to upload the pieces."
    : "Waiting for Wi-Fi to upload the pieces (upload on mobile data is off in Settings).",
  at: new Date().toISOString(),
  attempts: 0,
});

/** Whether a storage object exists. Throws on anything but a definite
 *  "not there", so a network error is never taken for a missing piece. */
async function remoteExists(path: string): Promise<boolean> {
  try {
    await downloadUrlForPath(path);
    return true;
  } catch (e: any) {
    if (e?.code === "storage/object-not-found") return false;
    throw e;
  }
}

/**
 * Uploads the segments the cloud lacks, from the phone's copies. Returns the
 * cloud paths that now exist, in order (a piece gone from both is left out:
 * the merge then has a gap there instead of failing for ever), how many were
 * uploaded and how many are gone.
 */
async function uploadMissingSegments(
  mp: NonNullable<Recording["mergePending"]>
): Promise<{ remote: string[]; uploaded: number; gone: number }> {
  const remote: string[] = [];
  let uploaded = 0;
  let gone = 0;
  for (let i = 0; i < mp.count; i++) {
    const p = liveSegmentPath(mp.id, i);
    if (await remoteExists(p)) {
      remote.push(p);
      continue;
    }
    const local = mp.segments?.[i];
    const info = local ? await FileSystem.getInfoAsync(local) : null;
    if (local && info?.exists && (info.size ?? 0)) {
      await uploadToPath(local, p);
      uploaded++;
      remote.push(p);
    } else {
      gone++;
    }
  }
  return { remote, uploaded, gone };
}

/** Re-merges any live recordings whose cloud merge didn't complete. */
export async function retryPendingMerges(settings: Settings): Promise<number> {
  if (!isFirebaseConfigured || !isSignedIn()) return 0;
  // Launch, Sync and the background task can all land here at once.
  if (mergeRetryInFlight) return 0;
  mergeRetryInFlight = true;
  try {
    return await retryMerges(settings);
  } finally {
    mergeRetryInFlight = false;
  }
}

/** The owner's "try again" on a stuck take: drops the wait and runs now. */
export async function retryMergeNow(id: string, settings: Settings): Promise<number> {
  await setBackoff(id, null);
  await setBackoff(`dl:${id}`, null);
  // A pass already running read the wait before it was cleared and would skip
  // this take; run a fresh one once it ends.
  for (let i = 0; mergeRetryInFlight && i < 600; i++) await new Promise((res) => setTimeout(res, 500));
  return retryPendingMerges(settings);
}

async function retryMerges(settings: Settings): Promise<number> {
  // The old cap's counters: dropped, so takes it had given up on run again.
  AsyncStorage.removeItem("mergeReuploads.v1").catch(() => {});
  const all = await listRecordings();
  const backoff = await readBackoff();
  let fixed = 0;
  for (const r of all.filter((x) => x.mergePending && !activeMerges.has(x.id))) {
    const mp = r.mergePending!;
    if (waiting(backoff[r.id])) continue;
    let step = "createRemote";
    let gaps = 0;
    try {
      let remote = Array.from({ length: mp.count }, (_, i) => liveSegmentPath(mp.id, i));
      // Never uploaded in full (deferred to an allowed network, or cut off):
      // put back what the cloud lacks before asking for the merge.
      if (mp.segments && !mp.uploaded) {
        if (!(await canUploadNow(settings))) {
          logEvent(`retry merge ${r.base}: segment upload waits for an allowed network`);
          if (r.mergeError?.kind !== "waiting") await noteMerge(r, waitingForNetwork(settings));
          continue;
        }
        step = "segment upload";
        logEvent(`retry merge ${r.base}: uploading what the cloud lacks of ${mp.count} segments`);
        const got = await uploadMissingSegments(mp);
        if (got.gone) logEvent(`retry merge ${r.base}: ${got.gone} segments are on neither the phone nor the cloud`);
        if (!got.remote.length) throw PlainError("None of this recording's pieces are left on the phone or in the cloud.");
        gaps = got.gone;
        remote = got.remote;
        await commitMeta(r, (cur) => (cur.mergePending ? { ...cur, mergePending: { ...cur.mergePending, uploaded: true } } : cur));
      }
      logEvent(`retry merge ${r.base}: ${remote.length} segments`);
      step = "createRemote";
      if ((await isCanonical()) && !r.remoteCreated) {
        await createRemoteOnce(r);
        await commitMeta(r, (cur) => ({ ...cur, remoteCreated: true }));
      }
      step = "mergeAudio";
      try {
        await mergeAudioSegments(remote, await mergeDest(r));
      } catch (e: any) {
        // An interrupted upload leaves gaps the merge chokes on. Put back only
        // the missing pieces; if none was missing, the failure is the server's.
        if (!mp.segments || !(await canUploadNow(settings))) throw e;
        logEvent(`retry merge ${r.base}: mergeAudio failed (${e?.code ?? "?"}: ${String(e?.message ?? e)}), checking for missing segments`);
        step = "segment re-upload";
        const got = await uploadMissingSegments(mp);
        if (!got.uploaded && !got.gone) throw e;
        if (got.gone) logEvent(`retry merge ${r.base}: ${got.gone} segments are on neither the phone nor the cloud`);
        if (!got.remote.length) throw PlainError("None of this recording's pieces are left on the phone or in the cloud.");
        logEvent(`retry merge ${r.base}: re-uploaded ${got.uploaded} missing segments`);
        gaps = got.gone;
        remote = got.remote;
        step = "mergeAudio (after re-upload)";
        await mergeAudioSegments(remote, await mergeDest(r));
      }
      await setBackoff(r.id, null);
      // The cloud audio is complete now, so mark it transcribable before
      // attempting the local copy — the download is for playback only.
      const merged = await commitMeta(r, (cur) => ({
        ...cur,
        mergePending: undefined,
        mergeError: undefined,
        mergedInCloud: true,
        // Pieces lost before the join leave holes the owner must be told of.
        // Added, not set: these are segments that were in the list and have
        // since gone, a different loss from the lostSegments counted at
        // stop, which were never in it. Setting would erase that record.
        ...(gaps ? { audioGaps: (cur.audioGaps ?? 0) + gaps } : {}),
        mergeLocalPending: { id: mp.id, segments: mp.segments },
        transcriptStatus: cur.transcriptStatus === "none" ? "pending" : cur.transcriptStatus,
      }));
      step = "upload";
      const up = await tryUpload(merged, settings, { skipAudio: true });
      const committed = await commitMeta(merged, (cur) => ({ ...cur, uploadStatus: up.uploadStatus, remoteCreated: up.remoteCreated ?? cur.remoteCreated }));
      fixed++;
      step = "download";
      if (await fetchMergedLocal(committed, settings, mp.segments)) {
        await commitMeta(committed, (cur) => ({ ...cur, mergeLocalPending: undefined }));
      }
      logEvent(`recovered merge for ${r.base}`);
    } catch (e: any) {
      logEvent(`retry merge failed ${r.base} at ${step} (${e?.code ?? "?"}): ${String(e?.message ?? e)}`);
      // Past the merge, the take is joined; what failed is bookkeeping.
      if (step !== "upload" && step !== "download") await noteMergeFailure(r, step, e);
    }
  }
  // Merged in the cloud, but the phone still plays the first segment.
  for (const r of all.filter((x) => x.mergeLocalPending && !x.mergePending && !activeMerges.has(x.id))) {
    if (await fetchMergedLocal(r, settings, r.mergeLocalPending!.segments)) {
      await commitMeta(r, (cur) => ({ ...cur, mergeLocalPending: undefined }));
      logEvent(`downloaded merged audio for ${r.base}`);
    }
  }
  return fixed;
}

/**
 * Re-runs transcription for recordings stuck on "pending" — e.g. the app was
 * closed before AssemblyAI finished a long job. Nothing else recovers these.
 * Marks "error" on failure so a genuinely-bad file can't retry-loop forever.
 */
export async function retryPendingTranscriptions(
  settings: Settings
): Promise<number> {
  // Cloud mode: the backend transcribes and pullCloudTranscripts collects the
  // result, so on-device retry would double-transcribe. Only fall back to
  // local transcription when there's no cloud (offline / signed out).
  if (isFirebaseConfigured && isSignedIn()) return 0;
  if (retryInFlight || !settings.assemblyAiKey) return 0;
  retryInFlight = true;
  try {
    const all = await listRecordings();
    let n = 0;
    for (const r of all.filter(
      (x) => x.transcriptStatus === "pending" || x.transcriptStatus === "error"
    )) {
      if (activeTranscriptions.has(r.id)) continue; // already transcribing
      if (r.transcriptStatus === "error") {
        if (erroredRetried.has(r.id)) continue; // retry a bad one once per session
        erroredRetried.add(r.id);
      }
      const info = await FileSystem.getInfoAsync(audioPath(r));
      // Cloud-URL transcription doesn't need the local file; only skip if it's
      // neither on this device nor reachable in the cloud.
      if (!info.exists && !(isFirebaseConfigured && isSignedIn())) continue;
      try {
        logEvent(`retry transcription ${r.base} dur=${r.durationSeconds}s`);
        await transcribeExisting(r, settings);
        n++;
      } catch (e: any) {
        await writeMeta({ ...r, transcriptStatus: "error" });
        logEvent(`retry transcription failed ${r.base}: ${String(e?.message ?? e)}`);
      }
    }
    if (n) await flushLog();
    return n;
  } finally {
    retryInFlight = false;
  }
}

export async function flushPendingUploads(settings: Settings): Promise<number> {
  if (!isFirebaseConfigured || !isSignedIn()) return 0;
  if (await isCanonical()) return 0; // cloud.flushUploads owns this now
  if (!(await canUploadNow(settings))) return 0;
  const all = await listRecordings();
  let n = 0;
  for (const r of all.filter((x) => x.uploadStatus === "pending")) {
    try {
      // Never the audio for a cloud-merged take: this runs on a timer and has
      // overwritten a finished merge with segment zero while the merge was
      // still being downloaded.
      await uploadRecording(r, { skipAudio: !!r.mergedInCloud || !!r.mergePending });
      await writeMeta({ ...r, uploadStatus: "uploaded" });
      n++;
    } catch {
      /* keep pending */
    }
  }
  return n;
}

/**
 * Cloud mode: pulls transcripts the backend produced while the app was closed.
 * For each local recording still "pending"/"processing", reads the cloud meta;
 * when the server marks it "done", downloads the transcript + utterances and
 * updates the local copy. This is what makes server-side transcription show up
 * in the app without keeping it open.
 */
export async function pullCloudTranscripts(settings: Settings): Promise<number> {
  if (!isFirebaseConfigured || !isSignedIn()) return 0;
  if (await isCanonical()) return 0; // cloud.pullTranscripts owns this now
  const all = await listRecordings();
  let n = 0;
  for (const r of all.filter(
    (x) => x.transcriptStatus === "pending" || x.transcriptStatus === "processing"
  )) {
    try {
      const remote = await fetchRemoteMeta(remoteObjectPath(r, "json"));
      if (remote.transcriptStatus === "done") {
        await downloadRemoteFile(remoteObjectPath(r, "txt"), transcriptPath(r));
        await downloadRemoteFile(remoteObjectPath(r, "aai.json"), aaiJsonPath(r));
        await writeMeta({
          ...r,
          // The run's labels, owner reset and revision come in through the
          // merge: stamped with transcribedAt, they beat labels made against
          // the previous run and lose to anything the owner set since. First,
          // so the explicit fields below keep precedence.
          ...mergeNewest(r, remote, { serverWinsTies: true }),
          // CONTAINMENT (as in reconcileFromCloud): the files were just
          // written under OUR folder; a cloud folder change is not applied
          // locally by this path.
          folder: r.folder,
          fieldsUpdatedAt: { ...mergeNewest(r, remote, { serverWinsTies: true }).fieldsUpdatedAt, ...(r.fieldsUpdatedAt?.folder ? { folder: r.fieldsUpdatedAt.folder } : {}) },
          transcriptStatus: "done",
          // A cap-stopped take can save 0 locally; the server backfills the
          // true duration from AssemblyAI — bring it down with the transcript.
          durationSeconds: r.durationSeconds || remote.durationSeconds || 0,
          topic: remote.topic ?? r.topic,
          aaiTranscriptId: remote.aaiTranscriptId ?? r.aaiTranscriptId,
          audioDurationSec: remote.audioDurationSec ?? r.audioDurationSec,
          transcribedAt: remote.transcribedAt ?? r.transcribedAt,
          estCostUsd: remote.estCostUsd ?? r.estCostUsd,
        });
        n++;
        logEvent(`pulled cloud transcript ${r.base}`);
      } else if (remote.transcriptStatus === "error") {
        await writeMeta({ ...r, transcriptStatus: "error" });
      } else if (
        remote.transcriptStatus === "processing" &&
        r.transcriptStatus === "pending"
      ) {
        await writeMeta({ ...r, transcriptStatus: "processing" });
      }
    } catch {
      /* remote meta not ready yet — try again next time */
    }
  }
  if (n) await flushLog();
  return n;
}

/**
 * Pulls the Mac's edits down. For every recording we also hold locally, each
 * synced field takes whichever side edited it more recently. A folder change
 * from the Mac moves the local files; the cloud objects were already moved by
 * the server, so nothing is uploaded here. Returns how many changed.
 */
export async function reconcileFromCloud(): Promise<number> {
  if (!isFirebaseConfigured || !isSignedIn()) return 0;
  if (await isCanonical()) return 0; // the listener owns this now
  const local = await listRecordings();
  const byId = new Map(local.map((r) => [r.id, r]));
  let changed = 0;
  let entries: RemoteEntry[] = [];
  try {
    entries = await listRemote();
  } catch {
    return 0;
  }
  for (const e of entries) {
    try {
      const remote = await fetchRemoteMeta(e.jsonPath);
      const mine = byId.get(remote.id);
      if (!mine) {
        // Known to the cloud, absent here: a reinstall or a cleared app. A
        // local entry with no audio is still a recording the library can
        // show, label and re-download; without it the archive and the phone
        // silently disagree about what exists.
        await writeMeta({ ...remote, uploadStatus: "uploaded", mergedInCloud: true });
        changed++;
        logEvent(`reconcile: restored entry for ${remote.base}`);
        continue;
      }
      // The server's copy is the authority on a tie, so both sides converge.
      const merged = mergeNewest(mine, remote, { serverWinsTies: true });
      // CONTAINMENT: a folder change is noted but local files are not moved
      // yet (see commit a3d9360). Keep OUR folder and OUR folder stamp
      // together, or the old value would carry the new stamp and no later
      // sync could repair it.
      let next: Recording = merged;
      if (merged.folder !== mine.folder) {
        next = { ...merged, folder: mine.folder,
          fieldsUpdatedAt: { ...(merged.fieldsUpdatedAt ?? {}), folder: mine.fieldsUpdatedAt?.folder ?? "" } };
        if (!next.fieldsUpdatedAt!.folder) delete next.fieldsUpdatedAt!.folder;
        logEvent(`reconcile: cloud folder ${merged.folder} for ${mine.base} noted, local move deferred`);
      }
      if (JSON.stringify(next) === JSON.stringify(mine)) continue;
      await writeMeta(next);
      changed++;
    } catch {
      /* one bad sidecar must not stop the rest */
    }
  }
  return changed;
}
