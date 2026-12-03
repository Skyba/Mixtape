/**
 * Canonical cloud client (phase "canonical" of the storage migration, see
 * mixtape-private/docs/migration/plan.md). The Firestore document
 * recordings/{uid}/items/{id} is the record of truth; this module keeps the
 * local sidecar in step with it and sends every edit through the server:
 *
 *  - createRecording before the audio goes up; the audio object is create-only;
 *  - every metadata edit travels through the outbox to patchMeta;
 *  - a listener on the collection brings the Mac's and the server's changes
 *    down; transcripts are downloaded per revision into a staging dir and
 *    installed atomically.
 *
 * Every local write goes through updateMeta(id, fn): it re-reads the current
 * sidecar under a per-id lock and changes only the fields the operation owns,
 * so a slow download cannot put back a folder an edit changed meanwhile.
 * Nothing here writes meta.json, transcripts or utterances to the bucket.
 */
import {
  collection, doc, getDoc, getDocFromServer, onSnapshot, query, runTransaction, where, type Unsubscribe,
} from "firebase/firestore";
import * as FileSystem from "expo-file-system/legacy";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { callFunction, currentUid, db, ensureSignedIn, isFirebaseConfigured, isSignedIn, putFileCreateOnly, remoteCanonicalPath, downloadRemoteFile } from "./firebase";
import { audioPath, listRecordings, writeMeta, normalizeRecording, revisionDir, updateMeta, deleteRecording } from "./recordings";
import { mergeNewest } from "./attribution";
import { logEvent } from "./log";
import { getSettings, saveSettings } from "./storage";
import type { Recording } from "./types";

export type Phase = "legacy" | "frozen" | "sealed" | "rolling-back" | "canonical";

let cachedPhase: { at: number; phase: Phase } | null = null;
const CANON_KEY = "phase.canonical.seen";
let seenCanonical: boolean | null = null;
let seenInit: Promise<void> | null = null;
async function sawCanonical(): Promise<boolean> {
  if (seenCanonical === true) return true;
  // One initialisation, and a latch set meanwhile is never overwritten.
  if (!seenInit) seenInit = (async () => {
    try {
      const v = (await AsyncStorage.getItem(CANON_KEY)) === "1";
      if ((seenCanonical as boolean | null) !== true) seenCanonical = v;
      if (v) latchPersisted = true;
    } catch { seenInit = null; } // unknown this time; asked again on the next read
  })();
  await seenInit;
  return (seenCanonical as boolean | null) === true;
}
/**
 * The migration phase, as the server sees it. Cached for a minute. Once this
 * phone has seen "canonical" it never falls back to legacy on a failed or
 * signed-out read: the cut-over is one-way, and taking the legacy path even
 * once would write the old layout.
 */
let latchPersisted = false;
export async function readPhase(): Promise<Phase> {
  // The latch wins over everything: cached reads, fresh reads, failures.
  if (await sawCanonical()) {
    if (!latchPersisted) { try { await AsyncStorage.setItem(CANON_KEY, "1"); latchPersisted = true; } catch {} }
    return "canonical";
  }
  if (!isFirebaseConfigured || !isSignedIn()) return "legacy";
  if (cachedPhase && Date.now() - cachedPhase.at < 60_000) return cachedPhase.phase;
  try {
    const s = await getDoc(doc(db(), "config", "migration"));
    const p = (s.exists() ? (s.data() as any).phase : "legacy") as Phase;
    const phase: Phase = ["legacy", "frozen", "sealed", "rolling-back", "canonical"].includes(p) ? p : "sealed";
    // A concurrent read may have latched while this one was in flight.
    if (seenCanonical === true) return "canonical";
    cachedPhase = { at: Date.now(), phase };
    if (phase === "canonical") {
      seenCanonical = true;
      try { await AsyncStorage.setItem(CANON_KEY, "1"); latchPersisted = true; } catch {}
    }
    return phase;
  } catch {
    if (seenCanonical === true) return "canonical";
    return cachedPhase?.phase ?? "legacy";
  }
}
export const isCanonical = async () => (await readPhase()) === "canonical";
/** Last known answer without a network round trip (false until read once). */
export const isCanonicalSync = () => cachedPhase?.phase === "canonical" || seenCanonical === true;

const PEOPLE_KEY = "crmPeople";
export type Person = { id: string; name: string };

/** Screens subscribe to learn that sidecars changed under them. */
const listeners = new Set<() => void>();
export function onCloudChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const notifyChange = () => { for (const cb of listeners) { try { cb(); } catch {} } };

/**
 * A callable whose timeout counts only time the JS was running. The SDK's own
 * timer is a plain setTimeout: with the phone locked the JS is suspended, and
 * on resume a 30-second timer set three minutes earlier fires at once, as
 * deadline-exceeded, while the request itself may be about to succeed (the
 * Nov 6 "merge" failure was createRecording's timer, not mergeAudio). Gaps
 * between ticks far longer than a tick are suspended time and are not counted.
 */
const TICK_MS = 1000;
/** True for callAwake's own timeout (the request's fate is unknown). */
export const isAwakeTimeout = (e: any) => !!e && e.awakeTimeout === true;
export async function callAwake<T = any>(name: string, data: unknown, awakeMs = 30000): Promise<T> {
  let timer: ReturnType<typeof setInterval> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    let awake = 0;
    let last = Date.now();
    timer = setInterval(() => {
      const now = Date.now();
      awake += Math.min(now - last, 2 * TICK_MS);
      last = now;
      if (awake >= awakeMs) reject(Object.assign(new Error(`${name} timed out after ${Math.round(awakeMs / 1000)} s awake`), { code: "functions/deadline-exceeded", awakeTimeout: true }));
    }, TICK_MS);
  });
  try {
    // The SDK's timer only as a backstop, far beyond any awake budget.
    return await Promise.race([callFunction<T>(name, data, 24 * 60 * 60 * 1000), deadline]);
  } finally {
    if (timer) clearInterval(timer);
  }
}

/** Joins segments on the server; the budget counts only time the JS ran, like callAwake. */
export async function mergeAudioSegments(segments: string[], dest: string): Promise<string> {
  const res = await callAwake<{ path: string }>("mergeAudio", { segments, dest }, 540000);
  return res.path;
}

/** What the server knows about a recording, in the phone's shape. */
export function fromDoc(d: any): Partial<Recording> {
  // "stuck": the submit's answer was lost and the sweep could not settle it.
  // Shown as a failure the owner can act on, not "Transcribing…" forever.
  const statusMap: Record<string, Recording["transcriptStatus"]> = {
    none: "none", pending: "pending", processing: "processing", stuck: "error", done: "done", failed: "error",
  };
  const out: any = {
    ...d,
    transcriptStatus: statusMap[d.status] ?? "none",
    transcriptRevision: d.current ? d.current.rev : 0,
    uploadStatus: d.audio ? "uploaded" : "pending",
    mergedInCloud: !!d.audio,
    remoteCreated: true,
  };
  // null on the server is "unset" on the phone.
  for (const k of ["speakerId", "note", "place", "inputName", "topic", "meIncluded", "shareId", "summary", "detectedLanguage"]) if (out[k] === null) out[k] = undefined;
  delete out.audio; delete out.current; delete out.status; delete out.attempts; delete out.ops; delete out.uid; delete out.schema; delete out.migration; delete out.deletedAt; delete out.purge; delete out.shareDirty;
  return out;
}
/** The error of the newest failed attempt (fromDoc drops the attempts). */
function lastAttemptError(d: any): string | undefined {
  const failed = Object.values(d.attempts ?? {}).filter((a: any) => a && a.state === "failed" && a.error) as any[];
  failed.sort((a, b) => (b.rev ?? 0) - (a.rev ?? 0) || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  return failed[0] ? String(failed[0].error).slice(0, 300) : undefined;
}
/** Fields the server owns: copied verbatim, never merged by stamp. */
function serverOwned(d: any): Partial<Recording> {
  return {
    transcriptStatus: fromDoc(d).transcriptStatus,
    transcriptStuck: d.status === "stuck" ? true : undefined,
    transcriptError: d.status === "failed" ? lastAttemptError(d) : undefined,
    transcriptRevision: d.current ? d.current.rev : 0,
    aaiTranscriptId: d.aaiTranscriptId ?? undefined,
    audioDurationSec: d.audioDurationSec ?? undefined,
    transcribedAt: d.transcribedAt ?? undefined,
    estCostUsd: d.estCostUsd ?? undefined,
    detectedLanguage: d.detectedLanguage ?? undefined,
    mergedInCloud: !!d.audio,
    remoteCreated: true,
    ...(d.audio ? { uploadStatus: "uploaded" as const } : {}),
    ...(Array.isArray(d.speakerKeys) ? { speakerKeys: d.speakerKeys } : {}),
    ...(d.levels ? { levels: d.levels } : {}),
  };
}

/** Creates the document for a freshly saved recording (idempotent). */
export async function createRemote(r: Recording, opId: string): Promise<void> {
  const fields: Record<string, unknown> = {
    id: r.id, opId, folder: r.folder, base: r.base, speakers: r.speakers, tags: r.tags ?? [], private: !!r.private,
    note: r.note ?? null, place: r.place ?? null, inputName: r.inputName ?? null, meIncluded: r.meIncluded ?? null,
    recordedAt: r.recordedAt, durationSeconds: r.durationSeconds, language: r.language, owner: r.owner ?? null,
    shareId: r.shareId ?? null, fieldsUpdatedAt: r.fieldsUpdatedAt ?? {},
  };
  // Same opId every time: a create that landed but whose answer was lost
  // replays as a no-op, so a timeout is retried here once, not reported.
  try {
    await callAwake("createRecording", fields);
  } catch (e) {
    if (!isAwakeTimeout(e)) throw e;
    logEvent(`createRecording ${r.id}: timed out awake, retrying with the same opId`);
    await callAwake("createRecording", fields);
  }
}

/**
 * Uploads the audio once. A 403 on retry means an object is already there:
 * the server says what it is, and we adopt it only when the checksum proves
 * it is our bytes. No checksum on either side is a conflict, not a pass.
 */
/**
 * Recordings whose upload is running somewhere (the save's tryUpload, a
 * flush): a flush skips them instead of pushing the same file again.
 */
export const uploadInFlight = new Set<string>();
export const beginUpload = (id: string): boolean => { if (uploadInFlight.has(id)) return false; uploadInFlight.add(id); return true; };
export const endUpload = (id: string): void => { uploadInFlight.delete(id); };
const uploading = new Map<string, Promise<"uploaded" | "adopted" | "conflict">>();
export function uploadAudioOnce(r: Recording): Promise<"uploaded" | "adopted" | "conflict"> {
  // The save, the foreground handler and the background flush can each pick
  // up the same take: one upload per id, the others wait for its answer.
  const running = uploading.get(r.id);
  if (running) return running;
  const p = doUploadAudio(r).finally(() => { uploading.delete(r.id); });
  uploading.set(r.id, p);
  return p;
}
async function doUploadAudio(r: Recording): Promise<"uploaded" | "adopted" | "conflict"> {
  await ensureSignedIn();
  const dest = remoteCanonicalPath(r.id, "audio.m4a");
  const info = await FileSystem.getInfoAsync(audioPath(r), { md5: true });
  if (!info.exists) throw new Error("no local audio");
  try {
    await putFileCreateOnly(audioPath(r), dest, "audio/mp4");
    return "uploaded";
  } catch (e: any) {
    if (!/\b403\b/.test(String(e?.message ?? e))) throw e;
    const { audio } = await callAwake<{ audio: { generation: string; size: number; crc32c: string; md5: string | null } | null }>("audioDescriptor", { id: r.id });
    if (!audio) throw e; // denied for another reason (phase, auth): retry later
    const localMd5 = info.md5 ? hexToBase64(info.md5) : null;
    if (audio.md5 && localMd5 && audio.md5 === localMd5 && audio.size === (info.size ?? -1)) return "adopted";
    logEvent(`audio conflict for ${r.id}: remote ${audio.size}B md5 ${audio.md5 ?? "-"}, local ${info.size}B md5 ${localMd5 ?? "-"}`);
    return "conflict";
  }
}

let unsub: Unsubscribe | null = null;
let applying: Promise<void> = Promise.resolve();
/**
 * Keeps the local sidecars in step with the documents. Client fields merge
 * newest-wins against unsent local edits; server fields are copied verbatim.
 * Documents the phone has never seen become local entries without audio.
 * Snapshots are applied one at a time, in order.
 */
export function startListener(): void {
  if (unsub || !isFirebaseConfigured || !isSignedIn()) return;
  syncOwnerProfile().catch((e) => logEvent(`owner profile failed ${String(e?.message ?? e)}`));
  syncPeople().catch((e) => logEvent(`people failed ${String(e?.message ?? e)}`));
  const q = query(collection(db(), "recordings", currentUid(), "items"), where("deletedAt", "==", null));
  unsub = onSnapshot(q, (snap) => {
    applying = applying.then(() => applySnapshot(snap)).catch((e) => logEvent(`listener error ${String(e?.message ?? e)}`));
  }, (e) => {
    // A failed listener is dead (signed out mid-session, for one): let the
    // next sync start a new one instead of believing this one still runs.
    logEvent(`listener failed ${String(e?.message ?? e)}`);
    unsub = null;
  });
}
async function applySnapshot(snap: any): Promise<void> {
  const local = await listRecordings();
  const byId = new Map(local.map((r) => [r.id, r]));
  let changed = 0;
  let needPull = false;
  for (const d of snap.docs) {
    const data = d.data() as any;
    if (data.stub) continue;
    const mine = byId.get(data.id);
    if (!mine) {
      // No uploadStatus override here. fromDoc already derives it from
      // d.audio and serverOwned only sets it when the server really has the
      // audio; forcing "uploaded" told the phone a take was safe in the cloud
      // when the document existed but d.audio did not. flushUploads only ever
      // retries "pending", so the one copy of the audio stayed on the device
      // and was never uploaded again, while the detail screen said uploaded.
      await writeMeta(normalizeRecording({ ...fromDoc(data), ...serverOwned(data) }));
      changed++;
      if (data.current) needPull = true;
      continue;
    }
    const r = await updateMeta(data.id, (cur) => {
      const merged = mergeNewest(cur, fromDoc(data), { serverWinsTies: true });
      return { ...merged, ...serverOwned(data), uploadStatus: data.audio ? "uploaded" : cur.uploadStatus,
        durationSeconds: cur.durationSeconds || data.durationSeconds || 0 };
    });
    if (r.changed) changed++;
    if (data.current && (mine.transcriptLocalRev ?? -1) !== data.current.rev) needPull = true;
  }
  // Absent from a SERVER snapshot: confirm the tombstone before removing
  // anything local — a cached, partial snapshot is not evidence.
  if (!snap.metadata.fromCache) {
    const ids = new Set(snap.docs.map((d: any) => d.id));
    for (const r of local) {
      if (!r.remoteCreated || ids.has(r.id)) continue;
      try {
        const s = await getDocFromServer(doc(db(), "recordings", currentUid(), "items", r.id));
        if (s.exists() && (s.data() as any).deletedAt) {
          logEvent(`listener: ${r.id} deleted on the server; removing local entry`);
          await deleteRecording(r); changed++;
        }
      } catch {}
    }
  }
  if (changed) notifyChange();
  if (needPull) pullTranscripts().then((n) => { if (n) notifyChange(); }).catch(() => {});
}
export function stopListener(): void { unsub?.(); unsub = null; }

let pulling: Promise<number> | null = null;
/**
 * Downloads the current transcript revision when the phone does not have it:
 * both files into a staging dir, verified by size against the document's
 * descriptors, then installed under the revision and pointed at by the
 * sidecar's transcriptLocalRev. The previous pair stays until then.
 */
export function pullTranscripts(): Promise<number> {
  if (pulling) return pulling;
  pulling = doPull().finally(() => { pulling = null; });
  return pulling;
}
async function doPull(): Promise<number> {
  if (!(await isCanonical())) return 0;
  const all = await listRecordings();
  let n = 0;
  for (const r of all) {
    // Any status: a failed or running re-run leaves the published one current.
    if (!r.transcriptRevision) continue;
    if (r.transcriptLocalRev === r.transcriptRevision) continue;
    try {
      const s = await getDoc(doc(db(), "recordings", currentUid(), "items", r.id));
      const cur = (s.data() as any)?.current;
      if (!cur || cur.rev !== r.transcriptRevision) continue;
      const stage = `${FileSystem.cacheDirectory}stage_${r.id.replace(/[^A-Za-z0-9]/g, "_")}_r${cur.rev}/`;
      await FileSystem.makeDirectoryAsync(stage, { intermediates: true });
      const okTxt = await downloadRemoteFile(remoteCanonicalPath(r.id, cur.txt.name), stage + "transcript.txt");
      const okAai = await downloadRemoteFile(remoteCanonicalPath(r.id, cur.aai.name), stage + "utterances.aai.json");
      const iTxt = await FileSystem.getInfoAsync(stage + "transcript.txt");
      const iAai = await FileSystem.getInfoAsync(stage + "utterances.aai.json");
      if (!okTxt || !okAai || !iTxt.exists || !iAai.exists || iTxt.size !== cur.txt.size || iAai.size !== cur.aai.size) {
        logEvent(`transcript r${cur.rev} for ${r.id}: download incomplete, keeping previous`);
        continue;
      }
      const dir = revisionDir(r, cur.rev);
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      await FileSystem.moveAsync({ from: stage + "transcript.txt", to: dir + "transcript.txt" });
      await FileSystem.moveAsync({ from: stage + "utterances.aai.json", to: dir + "utterances.aai.json" });
      // The pointer flips last; transcriptPath()/aaiJsonPath() follow it.
      // A transcript made on the phone named its own letters; the server's
      // run has other ones, so that map goes with it.
      await updateMeta(r.id, (c) => ({ ...c, transcriptLocalRev: cur.rev,
        ...(c.deviceTranscript ? { deviceTranscript: undefined, ...(c.speakerLabels ? {} : { speakerMap: undefined }) } : {}) }));
      await FileSystem.deleteAsync(stage, { idempotent: true }).catch(() => {});
      n++;
      logEvent(`installed transcript r${cur.rev} for ${r.base}`);
    } catch (e: any) {
      logEvent(`pullTranscripts ${r.id}: ${String(e?.message ?? e)}`);
    }
  }
  return n;
}

let flushing: Promise<number> | null = null;
/** Finishes uploads: creates missing documents, pushes audio once. */
export function flushUploads(canUpload: boolean): Promise<number> {
  // Launch, foreground, sign-in and Sync can all land here at once.
  if (flushing) return flushing;
  flushing = doFlush(canUpload).finally(() => { flushing = null; });
  return flushing;
}
async function doFlush(canUpload: boolean): Promise<number> {
  if (!(await isCanonical()) || !canUpload || !isSignedIn()) return 0;
  const all = await listRecordings();
  let n = 0;
  for (const r of all.filter((x) => x.uploadStatus === "pending" && !x.mergePending && !x.mergedInCloud && !x.damaged && !x.syncError)) {
    if (!beginUpload(r.id)) continue;
    try {
      if (!r.remoteCreated) {
        try {
          await createRemote(r, `create:${r.id}`);
        } catch (e: any) {
          // A refusal that retrying cannot change: say why and stop, instead
          // of "Not synced" forever. The detail screen offers a retry.
          const code = String(e?.code ?? "");
          if (/invalid-argument|failed-precondition/.test(code)) {
            await updateMeta(r.id, (c) => ({ ...c, syncError: String(e?.message ?? e).slice(0, 200) }));
            notifyChange();
          }
          throw e;
        }
        // A transcript already here was made on the phone (signed out):
        // the server transcribes the upload, and its run replaces this one.
        await updateMeta(r.id, (c) => ({ ...c, remoteCreated: true, syncError: undefined,
          ...(c.transcriptStatus === "done" && !c.transcriptRevision ? { deviceTranscript: true } : {}) }));
      }
      const res = await uploadAudioOnce(r);
      if (res === "conflict") { await updateMeta(r.id, (c) => ({ ...c, remoteCreated: true, uploadStatus: "skipped", audioConflict: true })); continue; }
      await updateMeta(r.id, (c) => ({ ...c, remoteCreated: true, uploadStatus: "uploaded", mergedInCloud: true }));
      n++;
    } catch (e: any) {
      logEvent(`flushUploads ${r.id}: ${String(e?.message ?? e)}`);
    } finally {
      endUpload(r.id);
    }
  }
  if (n) notifyChange();
  return n;
}

/**
 * One paid job per user request: the operation id is persisted on the
 * sidecar before the call and reused until the server acknowledges it.
 */
/** The server has no document for this id (it never reached the server). */
export const isNotFound = (e: any) => e?.code === "functions/not-found" || e?.code === "not-found";
/** Whether the server has recorded this operation (its answer may have been lost). */
async function opLanded(id: string, opId: string): Promise<{ landed: boolean; status?: string } | null> {
  try {
    const s = await getDocFromServer(doc(db(), "recordings", currentUid(), "items", id));
    const d = s.data() as any;
    return { landed: !!d?.ops?.[opId], status: d?.status };
  } catch { return null; }
}
export async function retranscribeRemote(id: string): Promise<void> {
  // A request left unacknowledged (a timeout) is settled first. Not landed
  // (or unknown): send it again under its id, so a late arrival stays one
  // job. Landed and still running: this tap is that request. Landed and
  // finished: a new operation, since its id would replay as a no-op.
  const prev = (await updateMeta(id, (c) => c)).rec.pendingOp;
  const s = prev ? await opLanded(id, prev) : null;
  if (s?.landed && (s.status === "pending" || s.status === "processing")) {
    await updateMeta(id, (c) => ({ ...c, pendingOp: undefined }));
    return;
  }
  const opId = prev && !s?.landed ? prev : `re:${id}:${Date.now()}`;
  await updateMeta(id, (c) => ({ ...c, pendingOp: opId }));
  try {
    await callAwake("retranscribe", { id, opId }, 60000);
  } catch (e) {
    // The answer was lost, not necessarily the request: ask the server.
    if (!isAwakeTimeout(e) || !(await opLanded(id, opId))?.landed) throw e;
  }
  await updateMeta(id, (c) => ({ ...c, pendingOp: undefined }));
}
export async function deleteRemote(id: string): Promise<void> {
  await callAwake("deleteRecording", { id, opId: `del:${id}` });
}

/**
 * A public share shows the names as they stand now: a correction on the phone
 * updates the share's map. Only onto a share of the same transcript revision
 * (or one published from the phone, which records none): another revision's
 * keys are other voices.
 */
export async function updateShareNames(shareId: string, rev: number, speakerMap: Record<string, string> | undefined): Promise<void> {
  const ref = doc(db(), "shares", shareId);
  await runTransaction(db(), async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists()) return;
    const at = (s.data() as any).transcriptRev;
    if (at != null && Number(at) !== rev) return;
    tx.update(ref, { speakerMap: speakerMap ?? null });
  });
}

function hexToBase64(hex: string): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63] + (b === undefined ? "=" : chars[(n >> 6) & 63]) + (c === undefined ? "=" : chars[n & 63]);
  }
  return out;
}

/** Who the owner is comes from the cloud profile, kept with their notes and
 *  pushed by tools/push-owner-profile.js; the phone keeps a copy for naming. */
export async function syncPeople(): Promise<void> {
  const snap = await getDoc(doc(db(), "ownerPeople", currentUid()));
  if (snap.exists()) await AsyncStorage.setItem(PEOPLE_KEY, JSON.stringify((snap.data() as any).people ?? []));
}
/** First-degree people from the CRM, as last synced. */
export async function getPeople(): Promise<Person[]> {
  try { return JSON.parse((await AsyncStorage.getItem(PEOPLE_KEY)) ?? "[]"); } catch { return []; }
}

export async function syncOwnerProfile(): Promise<void> {
  const snap = await getDoc(doc(db(), "ownerProfiles", currentUid()));
  if (!snap.exists()) return;
  const { name, bio } = snap.data() as { name?: string; bio?: string };
  const s = await getSettings();
  if (name && (name !== s.ownerName || (bio ?? "") !== s.ownerBio)) await saveSettings({ ...s, ownerName: name, ownerBio: bio ?? "" });
}
