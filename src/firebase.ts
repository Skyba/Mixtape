import { initializeApp, getApps, FirebaseApp } from "firebase/app";
import {
  getStorage,
  ref,
  getDownloadURL,
  listAll,
  deleteObject,
} from "firebase/storage";
import {
  initializeAuth,
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithCredential,
  GoogleAuthProvider,
  signOut,
  onAuthStateChanged,
  Auth,
  // getReactNativePersistence ships in the firebase RN build but is absent
  // from the default type entry (known firebase v12 typing gap).
  // @ts-expect-error - resolved at runtime by Metro's react-native condition
  getReactNativePersistence,
} from "firebase/auth";
import {
  getFirestore,
  initializeFirestore,
  doc,
  setDoc,
  deleteDoc,
  getDoc,
  Firestore,
} from "firebase/firestore";
import { getFunctions, httpsCallable } from "firebase/functions";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState } from "react-native";
import * as Updates from "expo-updates";
import * as FileSystem from "expo-file-system/legacy";
import type { Utterance } from "./transcription";
import * as Crypto from "expo-crypto";
import { firebaseConfig, isFirebaseConfigured } from "../firebaseConfig";
import { logEvent } from "./log";
import { Recording } from "./types";
import {
  audioPath,
  metaPath,
  transcriptPath,
  aaiJsonPath,
  normalizeRecording,
} from "./recordings";

export { isFirebaseConfigured };

function app(): FirebaseApp {
  return getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
}

// The SDK deletes the stored user on ANY failure of the launch reload except
// auth/network-request-failed (reloadAndSetCurrentUserOrClear), so a transient
// server or client error signs the phone out for good. The stored user is
// therefore only removed when the app itself signs out or has confirmed with
// the token server that the session is dead; otherwise it is kept and checked.
const USER_KEY_PREFIX = "firebase:authUser:";
let allowUserRemoval = false;
const RNPersistence: any = getReactNativePersistence(AsyncStorage);
class GuardedPersistence extends RNPersistence {
  async _remove(key: string): Promise<void> {
    if (key.startsWith(USER_KEY_PREFIX) && !allowUserRemoval) {
      logEvent("auth: SDK asked to delete the stored session; kept it (not a sign-out)");
      return;
    }
    return super._remove(key);
  }
}

// What the launch restore went through, for the log line when it fails.
let restoreNote = "";
const tag = (x: string) => x.slice(0, 6);

// Logs every failed call to the auth servers (code from the body, never the
// URL query or tokens), so the next drop says whether it was the network, the
// token server or the account lookup.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url: string = typeof input === "string" ? input : input?.url ?? "";
  const m = /^https:\/\/(identitytoolkit|securetoken)\.googleapis\.com(\/[^?]*)/.exec(url);
  if (!m) return realFetch(input, init);
  const what = `${m[1]}${m[2]}`;
  try {
    const res = await realFetch(input, init);
    if (!res.ok && typeof res.clone === "function") {
      res.clone().text().then((t) => {
        let code = t.slice(0, 80);
        try { code = JSON.parse(t)?.error?.message ?? code; } catch {}
        logEvent(`auth http ${what} ${res.status} ${code}`);
      }).catch(() => {});
    }
    return res;
  } catch (e: any) {
    logEvent(`auth http ${what} threw: ${String(e?.message ?? e)}`);
    throw e;
  }
}) as typeof fetch;

let _auth: Auth | null = null;
function auth(): Auth {
  if (_auth) return _auth;
  try {
    _auth = initializeAuth(app(), { persistence: GuardedPersistence as any });
    // Initialisation is queued, so this wraps the instance before the restore
    // runs. The SDK swallows the reload error; refreshing the token first
    // records it (and is a free retry when it was transient).
    const a = _auth as any;
    const orig = a.reloadAndSetCurrentUserOrClear;
    if (typeof orig === "function") {
      a.reloadAndSetCurrentUserOrClear = async function (this: any, user: any) {
        const exp = user?.stsTokenManager?.expirationTime;
        restoreNote = `stored token expiry ${exp ? new Date(exp).toISOString() : "?"}`;
        try { await user.getIdToken(); } catch (e: any) {
          restoreNote += `, token refresh failed: ${e?.code ?? ""} ${String(e?.message ?? e).slice(0, 120)}`;
        }
        await orig.call(this, user);
        if (!this.currentUser) restoreNote += ", SDK dropped it after the account reload";
      };
    }
  } catch {
    _auth = getAuth(app());
  }
  return _auth;
}

function userKey(): string {
  return `${USER_KEY_PREFIX}${firebaseConfig.apiKey}:${auth().name}`;
}

const RECOVER_RELOAD_KEY = "auth.recoverReloadAt";
let recovering: Promise<void> | null = null;
/**
 * Runs when the SDK came up signed out although a stored session is still
 * there and the app did not sign out. Asks the token server directly whether
 * the refresh token is good: a dead session is deleted (the normal signed-out
 * flow follows), a live one is handed back to the SDK. `allowReload` is false
 * in the background task: it never restarts the app.
 */
export function recoverKeptSession(where: string, allowReload: boolean): Promise<void> {
  if (!isFirebaseConfigured) return Promise.resolve();
  if (!recovering) {
    recovering = doRecover(where, allowReload).catch((e: any) => {
      logEvent(`auth recover (${where}) failed: ${String(e?.message ?? e)}`);
    }).finally(() => { recovering = null; });
  }
  return recovering;
}

async function doRecover(where: string, allowReload: boolean): Promise<void> {
  if (auth().currentUser || allowUserRemoval) return;
  const key = userKey();
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return;
  const stored = JSON.parse(raw);
  const refreshToken: string | undefined = stored?.stsTokenManager?.refreshToken;
  const who = `uid=${tag(String(stored?.uid ?? ""))}`;
  if (restoreNote) logEvent(`auth recover (${where}): SDK restore: ${restoreNote}`);
  if (!refreshToken) {
    logEvent(`auth recover (${where}): stored ${who} has no refresh token; deleting it`);
    await AsyncStorage.removeItem(key);
    return;
  }
  let res: Response;
  try {
    res = await realFetch(`https://securetoken.googleapis.com/v1/token?key=${firebaseConfig.apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
    });
  } catch (e: any) {
    logEvent(`auth recover (${where}): ${who} not checked, network: ${String(e?.message ?? e)}; kept for next launch`);
    return;
  }
  let body: any = null;
  try { body = await res.json(); } catch {}
  if (!res.ok) {
    const code = String(body?.error?.message ?? `http ${res.status}`);
    if (/^(TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN)/.test(code)) {
      logEvent(`auth recover (${where}): ${who} is really signed out (${code}); deleting the stored session`);
      await AsyncStorage.removeItem(key);
    } else {
      logEvent(`auth recover (${where}): ${who} check failed (${code}); kept for next launch`);
    }
    return;
  }
  logEvent(`auth recover (${where}): ${who} refresh token is VALID; restoring the session`);
  // Fresh tokens into the stored record, so the SDK's next read needs no refresh.
  if (body?.id_token && stored.stsTokenManager) {
    stored.stsTokenManager.accessToken = body.id_token;
    stored.stsTokenManager.refreshToken = body.refresh_token ?? refreshToken;
    stored.stsTokenManager.expirationTime = Date.now() + Number(body.expires_in ?? 3600) * 1000;
    await AsyncStorage.setItem(key, JSON.stringify(stored));
  }
  // The SDK's storage-event handler re-reads the stored user and adopts it
  // without the reload that dropped it (internal, so checked before use).
  const a = auth() as any;
  if (typeof a._onStorageEvent === "function") {
    try { await a._onStorageEvent(); } catch (e: any) {
      logEvent(`auth recover (${where}): in-place restore threw: ${String(e?.message ?? e)}`);
    }
  }
  if (auth().currentUser) {
    logEvent(`auth recover (${where}): session restored in place`);
    return;
  }
  // Otherwise restart the JS once, so the SDK reads the record afresh.
  if (!allowReload || AppState.currentState !== "active" || !Updates.isEnabled) {
    logEvent(`auth recover (${where}): not restored; the next launch reads the kept session`);
    return;
  }
  // Lazy: recordingFlow and pendingTake import this module.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isRecordingInProgress } = require("./recordingFlow");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { peekPending } = require("./pendingTake");
  if (isRecordingInProgress() || (await peekPending())) {
    logEvent(`auth recover (${where}): a take is recording or saving; no restart, the next launch reads the kept session`);
    return;
  }
  const last = Number(await AsyncStorage.getItem(RECOVER_RELOAD_KEY)) || 0;
  if (Date.now() - last < 10 * 60 * 1000) {
    logEvent(`auth recover (${where}): restarted less than 10 min ago; not again`);
    return;
  }
  await AsyncStorage.setItem(RECOVER_RELOAD_KEY, String(Date.now()));
  await logEvent(`auth recover (${where}): restarting the app once to restore the session`);
  await Updates.reloadAsync();
}

export function isSignedIn(): boolean {
  return !!auth().currentUser;
}

let _authReady: Promise<void> | null = null;
/**
 * Resolves once Firebase Auth has restored the persisted session from storage.
 * `currentUser` is null for the first moments after launch, so anything that
 * branches on isSignedIn() must await this first — otherwise it takes the
 * signed-out path (e.g. transcribing on-device work the backend already did).
 */
export function authReady(): Promise<void> {
  if (!isFirebaseConfigured) return Promise.resolve();
  if (!_authReady) {
    _authReady = new Promise((resolve) => {
      const un = onAuthStateChanged(auth(), () => {
        un();
        resolve();
      });
    });
  }
  return _authReady;
}

export function currentEmail(): string | null {
  return auth().currentUser?.email ?? null;
}

function currentUid(): string {
  const uid = auth().currentUser?.uid;
  if (!uid) throw new Error("Not signed in");
  return uid;
}

export async function signIn(
  email: string,
  password: string
): Promise<void> {
  await signInWithEmailAndPassword(auth(), email.trim(), password);
}

export async function signUp(
  email: string,
  password: string
): Promise<void> {
  await createUserWithEmailAndPassword(auth(), email.trim(), password);
}

export async function signInWithGoogleIdToken(
  idToken: string
): Promise<void> {
  const cred = GoogleAuthProvider.credential(idToken);
  await signInWithCredential(auth(), cred);
}

let userSignOut = false;
export async function signOutFirebase(): Promise<void> {
  userSignOut = true;
  allowUserRemoval = true;
  try {
    await signOut(auth());
  } finally {
    allowUserRemoval = false;
  }
}

export function subscribeAuth(
  cb: (email: string | null) => void
): () => void {
  return onAuthStateChanged(auth(), (u) => cb(u?.email ?? null));
}

/** Signed in or not (uid, not email: an account need not have one). */
export function subscribeSignedIn(cb: (signedIn: boolean) => void): () => void {
  if (!isFirebaseConfigured) return () => {};
  return onAuthStateChanged(auth(), (u) => cb(!!u));
}

const LAST_UID_KEY = "auth.lastUid";
const signInCbs = new Set<() => void>();
const signOutCbs = new Set<() => void>();
/** Runs after a sign-in during this session (not the restore at launch). */
export function onSignedIn(cb: () => void): () => void {
  signInCbs.add(cb);
  return () => { signInCbs.delete(cb); };
}
export function onSignedOut(cb: () => void): () => void {
  signOutCbs.add(cb);
  return () => { signOutCbs.delete(cb); };
}
let watching = false;
let lastMidSessionCheck = 0;
/**
 * Logs every auth change, so the next unexplained sign-out can be traced.
 * The last uid is persisted: a launch that restores no user although the
 * last session had one lost its session without the Settings button.
 */
export function watchAuth(): void {
  if (watching || !isFirebaseConfigured) return;
  watching = true;
  let prev: string | null | undefined; // undefined until the launch restore
  onAuthStateChanged(auth(), async (u) => {
    const uid = u?.uid ?? null;
    const was = prev;
    prev = uid;
    if (was === undefined) {
      let last: string | null = null;
      try { last = await AsyncStorage.getItem(LAST_UID_KEY); } catch {}
      if (uid) logEvent(`auth: restored signed in uid=${tag(uid)}`);
      else {
        let kept = false;
        try { kept = !!(await AsyncStorage.getItem(userKey())); } catch {}
        if (last) logEvent(`auth: restored SIGNED OUT, but the last session was signed in as uid=${tag(last)} and Settings sign-out was not used (session ${kept ? "kept in storage, checking it" : "gone from storage"})${restoreNote ? `; ${restoreNote}` : ""}`);
        else logEvent(`auth: restored signed out${kept ? " with a stored session; checking it" : ""}`);
        if (kept) recoverKeptSession("launch", true);
      }
      if (uid && uid !== last) AsyncStorage.setItem(LAST_UID_KEY, uid).catch(() => {});
      return;
    }
    if (was === uid) return;
    if (uid) {
      logEvent(`auth: signed in uid=${tag(uid)}${was ? ` (replacing uid=${tag(was)})` : ""}`);
      AsyncStorage.setItem(LAST_UID_KEY, uid).catch(() => {});
      for (const cb of signInCbs) { try { cb(); } catch {} }
    } else {
      const byUser = userSignOut;
      userSignOut = false;
      logEvent(`auth: signed OUT uid=${tag(was ?? "")} ${byUser ? "by the user (Settings)" : "NOT by the user (token revoked/expired or SDK cleared it)"}`);
      if (byUser) AsyncStorage.removeItem(LAST_UID_KEY).catch(() => {});
      for (const cb of signOutCbs) { try { cb(); } catch {} }
      // The SDK signs out by itself when a token call says the user is
      // invalid; the stored session was kept, so check it the same way.
      if (!byUser && Date.now() - lastMidSessionCheck > 10 * 60 * 1000) {
        lastMidSessionCheck = Date.now();
        recoverKeptSession("mid-session", false);
      }
    }
  });
}

async function ensureSignedIn(): Promise<void> {
  if (!auth().currentUser) {
    throw new Error("Not signed in — sign in under Settings to use cloud");
  }
}

function storage() {
  return getStorage(app());
}

let _db: Firestore | null = null;
// Firestore's default WebChannel transport is unreliable in React Native;
// force long-polling so reads/writes actually go through.
function db(): Firestore {
  if (_db) return _db;
  try {
    _db = initializeFirestore(app(), { experimentalForceLongPolling: true });
  } catch {
    _db = getFirestore(app());
  }
  return _db;
}

function remotePath(r: Recording, ext: string): string {
  return `recordings/${currentUid()}/${r.folder}/${r.base}.${ext}`;
}
/** Canonical blob path: rec2/{uid}/{id}/{name}. */
export function remoteCanonicalPath(id: string, name: string): string {
  return `rec2/${currentUid()}/${id}/${name}`;
}
export { db, currentUid, ensureSignedIn };

/** uid-namespaced cloud path for a recording's file (for downloads). */
export function remoteObjectPath(r: Recording, ext: string): string {
  return remotePath(r, ext);
}

async function putFile(localUri: string, dest: string, contentType: string) {
  const info = await FileSystem.getInfoAsync(localUri);
  if (!info.exists) return;
  const user = auth().currentUser;
  if (!user) throw new Error("Not signed in");
  const token = await user.getIdToken();
  // Stream the file straight from disk via the Storage REST endpoint. The old
  // path (fetch(uri).blob() → uploadBytes) loaded the WHOLE file into memory,
  // which OOM-crashed the upload for long recordings — short clips uploaded,
  // long ones were lost. uploadAsync streams natively with no size ceiling.
  const url =
    `https://firebasestorage.googleapis.com/v0/b/${firebaseConfig.storageBucket}` +
    `/o?name=${encodeURIComponent(dest)}`;
  const res = await FileSystem.uploadAsync(url, localUri, {
    httpMethod: "POST",
    // Firebase Storage REST auth uses "Firebase <idToken>", NOT "Bearer".
    headers: { Authorization: `Firebase ${token}`, "Content-Type": contentType },
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
  });
  if (res.status >= 300) {
    throw new Error(`upload ${res.status} ${String(res.body).slice(0, 120)}`);
  }
  logEvent(`upload ok ${dest.split("/").pop()} size=${info.size ?? 0}`);
}

/**
 * Uploads to a create-only destination (the Storage rules refuse an
 * overwrite, which surfaces as a 403). Same streaming path as putFile.
 */
export async function putFileCreateOnly(localUri: string, dest: string, contentType: string): Promise<void> {
  await putFile(localUri, dest, contentType);
}

export async function uploadRecording(
  r: Recording,
  opts?: { skipAudio?: boolean }
): Promise<void> {
  await ensureSignedIn();
  // After a cloud merge the remote .m4a is the whole recording while the local
  // file is still the first segment the entry was saved from. Uploading that
  // would overwrite an hour with three minutes.
  if (!opts?.skipAudio) {
    await putFile(audioPath(r), remotePath(r, "m4a"), "audio/mp4");
  }
  await putFile(metaPath(r), remotePath(r, "json"), "application/json");
  await putFile(transcriptPath(r), remotePath(r, "txt"), "text/plain");
  await putFile(aaiJsonPath(r), remotePath(r, "aai.json"), "application/json");
}

export async function deleteRemoteRecording(r: Recording): Promise<void> {
  await ensureSignedIn();
  for (const ext of ["m4a", "json", "txt", "aai.json"]) {
    try {
      await deleteObject(ref(storage(), remotePath(r, ext)));
    } catch {
      /* may not exist */
    }
  }
}

export type RemoteEntry = { folder: string; base: string; jsonPath: string };

export async function listRemote(): Promise<RemoteEntry[]> {
  await ensureSignedIn();
  const root = ref(storage(), `recordings/${currentUid()}`);
  const top = await listAll(root);
  const entries: RemoteEntry[] = [];
  for (const folderRef of top.prefixes) {
    const folder = folderRef.name;
    if (folder === "_live") continue; // internal live-segment temp files
    const inside = await listAll(folderRef);
    for (const item of inside.items) {
      if (!item.name.endsWith(".json") || item.name.endsWith(".aai.json"))
        continue;
      entries.push({
        folder,
        base: item.name.replace(/\.json$/, ""),
        jsonPath: item.fullPath,
      });
    }
  }
  return entries;
}

export async function fetchRemoteMeta(jsonPath: string): Promise<Recording> {
  await ensureSignedIn();
  const url = await getDownloadURL(ref(storage(), jsonPath));
  const res = await fetch(url);
  return normalizeRecording(await res.json());
}

export async function downloadRemoteFile(
  remote: string,
  destUri: string
): Promise<boolean> {
  try {
    await ensureSignedIn();
    const url = await getDownloadURL(ref(storage(), remote));
    const res = await FileSystem.downloadAsync(url, destUri);
    // downloadAsync writes an error page as readily as the file, and a
    // dropped connection can leave it short: only a complete 2xx counts.
    if (res.status < 200 || res.status >= 300) return false;
    const h = (k: string) => Object.entries(res.headers ?? {}).find(([n]) => n.toLowerCase() === k)?.[1];
    const len = Number(h("content-length"));
    if (len && !h("content-encoding")) {
      const info = await FileSystem.getInfoAsync(destUri);
      if (!info.exists || info.size !== len) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Returns a fetchable download URL for a storage path (AAI can read it). */
export async function downloadUrlForPath(path: string): Promise<string> {
  await ensureSignedIn();
  return getDownloadURL(ref(storage(), path));
}

// Firebase Hosting default domain for this project — used for share links.
const SHARE_BASE = `https://${firebaseConfig.projectId}.web.app/r/`;

/**
 * A share id is a bearer token: anyone holding it can read the transcript, so
 * it comes from the system CSPRNG. Math.random is V8's xorshift128+, whose
 * state can be recovered from output, which would let someone holding a few of
 * your links work out the others. Bytes at or above `max` are discarded so no
 * character is favoured by the modulo.
 */
function randomId(): string {
  const c = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const max = 256 - (256 % c.length);
  let s = "";
  while (s.length < 20) {
    const bytes = Crypto.getRandomBytes(24);
    for (let i = 0; i < bytes.length && s.length < 20; i++) {
      if (bytes[i] < max) s += c[bytes[i] % c.length];
    }
  }
  return s;
}

/** Publishes a recording to a public Firestore doc; returns the share URL. */
export async function publishShare(
  rec: Recording,
  utterances: Utterance[]
): Promise<{ shareId: string; url: string }> {
  await ensureSignedIn();
  // A link the server closed (private, deleted, ended live take) can't be
  // read or written again; publishing makes a new one.
  let shareId = rec.shareId;
  if (shareId) {
    try {
      const s = await getDoc(doc(db(), "shares", shareId));
      if (s.exists() && (s.data() as any).revoked) shareId = undefined;
    } catch (e: any) {
      if (e?.code === "permission-denied") shareId = undefined;
      else throw e;
    }
  }
  shareId = shareId || randomId();
  await setDoc(doc(db(), "shares", shareId), {
    ownerUid: currentUid(),
    base: rec.base,
    recordedAt: rec.recordedAt,
    durationSeconds: rec.durationSeconds,
    language: rec.language ?? "",
    speakers: rec.speakers ?? [],
    speakerMap: rec.speakerMap ?? null,
    topic: rec.topic ?? null,
    summary: rec.summary ?? null,
    utterances: utterances ?? [],
    createdAt: new Date().toISOString(),
  });
  return { shareId, url: SHARE_BASE + shareId };
}

export async function unpublishShare(shareId: string): Promise<void> {
  await ensureSignedIn();
  try {
    await deleteDoc(doc(db(), "shares", shareId));
  } catch (e: any) {
    // The rules refuse deleting a link that no longer exists: already gone
    // (an earlier offline unpublish that landed late) is what was wanted.
    if (e?.code !== "permission-denied") throw e;
    const s = await getDoc(doc(db(), "shares", shareId));
    if (s.exists()) throw e;
  }
}

/** Creates a live share doc up-front; returns its id + URL. */
export async function createLiveShare(meta: {
  base: string;
  speakers: string[];
  language: string;
}): Promise<{ shareId: string; url: string }> {
  await ensureSignedIn();
  const shareId = randomId();
  await setDoc(doc(db(), "shares", shareId), {
    ownerUid: currentUid(),
    createdAt: new Date().toISOString(),
    live: true,
    base: meta.base,
    speakers: meta.speakers,
    speakerMap: null,
    language: meta.language,
    topic: null,
    summary: null,
    utterances: [],
    durationSeconds: 0,
    recordedAt: new Date().toISOString(),
  });
  return { shareId, url: SHARE_BASE + shareId };
}

/** Merges new data into an existing share doc (live updates). */
export async function updateShare(
  shareId: string,
  data: Record<string, unknown>
): Promise<void> {
  await ensureSignedIn();
  await setDoc(doc(db(), "shares", shareId), data, {
    merge: true,
  });
}

export function shareUrl(shareId: string): string {
  return SHARE_BASE + shareId;
}

/** Storage path scoped to the signed-in user. */
export function userPath(rel: string): string {
  return `recordings/${currentUid()}/${rel}`;
}

export async function uploadToPath(
  localUri: string,
  dest: string
): Promise<void> {
  await ensureSignedIn();
  await putFile(localUri, dest, "audio/mp4");
}

/** Concatenates uploaded segment files into one m4a via the Cloud Function. */
/** Calls a callable Cloud Function as the signed-in user. */
export async function callFunction<T = any>(name: string, data: unknown, timeoutMs = 30000): Promise<T> {
  await ensureSignedIn();
  const fn = httpsCallable(getFunctions(app(), "us-central1"), name, { timeout: timeoutMs });
  const res: any = await fn(data);
  return res.data as T;
}

export async function uploadDebugLog(text: string): Promise<void> {
  if (!isSignedIn()) return;
  // Write to a temp file and stream it up — the old Blob+uploadBytes path is
  // unreliable in RN, which is why the cloud log kept going stale.
  try {
    const tmp = `${FileSystem.cacheDirectory}debug-log.txt`;
    await FileSystem.writeAsStringAsync(tmp, text);
    await putFile(tmp, userPath("_logs/log.txt"), "text/plain");
  } catch {
    /* best-effort */
  }
}

export function liveSegmentPath(id: string, index: number): string {
  return userPath(`_live/${id}/seg${String(index).padStart(4, "0")}.m4a`);
}
export function liveMergedPath(id: string): string {
  return userPath(`_live/${id}/merged.m4a`);
}

export type ApiKeyInfo = {
  id: string;
  label: string;
  prefix: string | null;
  scopes: string[];
  hidePrivate: boolean;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
};

function fn(name: string) {
  return httpsCallable(getFunctions(app(), "us-central1"), name);
}

/** Creates an API key; the raw key is returned ONCE. */
export async function createApiKey(
  label: string,
  scopes: string[],
  opts: { includePrivate?: boolean; expiresInDays?: number } = {}
): Promise<{ key: string; prefix: string }> {
  await ensureSignedIn();
  const res: any = await fn("createApiKey")({ label, scopes, ...opts });
  return res.data;
}

export async function listApiKeys(): Promise<ApiKeyInfo[]> {
  await ensureSignedIn();
  const res: any = await fn("listApiKeys")({});
  return res.data.keys;
}

export async function revokeApiKey(id: string): Promise<void> {
  await ensureSignedIn();
  await fn("revokeApiKey")({ id });
}
