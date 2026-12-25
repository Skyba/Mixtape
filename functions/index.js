const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onObjectFinalized } = require("firebase-functions/v2/storage");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");
const ffmpegPath = require("ffmpeg-static");
const { execFile } = require("child_process");
const crypto = require("crypto");
const express = require("express");
const os = require("os");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
if (!admin.apps.length) admin.initializeApp();

const ALL_SCOPES = [
  "read:meta",
  "read:transcripts",
  "read:json",
  "read:audio",
];
// Granted only when asked for by name. A key minted with no scopes stays
// read-only, so a leaked read key can never rewrite anything.
const WRITE_SCOPES = ["write:meta"];
const lib = require("./lib");
const { ownerAttribution, canonStamp, validField, PatchError, applyPatch, AAI, AAI_RATE_PER_HOUR, LANG_CODES, LANG_NAMES, renderTranscript, acceptSpeakerMapping, inferSpeakerMap, inferTopic, speakerIdentification } = lib;
const { makeCanonical } = require("./canonical");
const { makeReview } = require("./review");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const TRANSCRIBE_SECRETS = ["ASSEMBLYAI_KEY", "ANTHROPIC_KEY", "TRANSCRIBE_WEBHOOK_SECRET"];

// The owner is whoever has an ownerProfiles document, which only an admin
// writes (tools/push-owner-profile.js). Self-signup is off, but accounts made
// before that can still sign in, and none of them may spend the AssemblyAI or
// Anthropic budget or reach these callables.
const OWNER_CACHE_MS = 5 * 60 * 1000;
const ownerCache = new Map();
async function isOwner(uid) {
  if (!uid) return false;
  const hit = ownerCache.get(uid);
  if (hit && Date.now() - hit.at < OWNER_CACHE_MS) return hit.ok;
  const ok = (await admin.firestore().collection("ownerProfiles").doc(uid).get()).exists;
  ownerCache.set(uid, { ok, at: Date.now() });
  return ok;
}
async function ownerOnly(req) {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required.");
  if (!(await isOwner(uid))) throw new HttpsError("permission-denied", "This account is not the owner.");
  return uid;
}

// ----- API key management (server-side hashing; raw key shown once) -----
// A new key skips private recordings unless asked otherwise, and may expire.
exports.createApiKey = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const { label, scopes, includePrivate, expiresInDays } = req.data || {};
  const raw = "mxt_live_" + crypto.randomBytes(24).toString("hex");
  // A misspelled scope used to be filtered out silently, leaving a key with
  // no scopes at all — which read nothing except /recordings, whose gate was
  // missing. Refuse the name instead of quietly minting a key that does not
  // do what the caller asked.
  if (scopes != null && !Array.isArray(scopes)) {
    throw new HttpsError("invalid-argument", "scopes must be an array");
  }
  const unknown = (scopes || []).filter((s) => !ALL_SCOPES.includes(s) && !WRITE_SCOPES.includes(s));
  if (unknown.length) {
    throw new HttpsError("invalid-argument", "unknown scopes: " + unknown.join(", "));
  }
  const valid = Array.isArray(scopes) && scopes.length ? scopes : ALL_SCOPES;
  const days = Number(expiresInDays);
  if (expiresInDays != null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) {
    throw new HttpsError("invalid-argument", "expiresInDays must be 1..3650");
  }
  await admin
    .firestore()
    .collection("apiKeys")
    .doc(sha256(raw))
    .set({
      ownerUid: uid,
      // An app without the private switch can't show what it got; the
      // label it lists says so.
      label: (label || "API key") + (includePrivate !== true ? " · skips private" : ""),
      scopes: valid,
      prefix: raw.slice(0, 16),
      hidePrivate: includePrivate !== true,
      expiresAt: expiresInDays != null ? new Date(Date.now() + days * 86400000).toISOString() : null,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    });
  return { key: raw, prefix: raw.slice(0, 16) };
});

exports.listApiKeys = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const snap = await admin
    .firestore()
    .collection("apiKeys")
    .where("ownerUid", "==", uid)
    .get();
  return {
    keys: snap.docs.map((d) => ({
      id: d.id,
      // Keys from tools/create-reader-key.js carry a name and no prefix.
      label: d.data().label || d.data().name || "API key",
      prefix: d.data().prefix || null,
      scopes: d.data().scopes || [],
      hidePrivate: d.data().hidePrivate === true,
      expiresAt: d.data().expiresAt || null,
      createdAt: d.data().createdAt,
      lastUsedAt: d.data().lastUsedAt || null,
    })),
  };
});

exports.revokeApiKey = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const { id } = req.data || {};
  const ref = admin.firestore().collection("apiKeys").doc(String(id));
  const doc = await ref.get();
  if (doc.exists && doc.data().ownerUid === uid) await ref.delete();
  return { ok: true };
});

// ----- Public REST API (Bearer key auth) -----
const apiApp = express();

async function authKey(req, res, next) {
  const m = (req.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return res.status(401).json({ error: "missing bearer token" });
  const token = m[1].trim();
  // Reject anything that isn't a well-formed key BEFORE hitting Firestore, so
  // random-token spraying can't rack up document reads.
  if (!/^mxt_live_[0-9a-f]{48}$/.test(token)) {
    return res.status(401).json({ error: "invalid key" });
  }
  const doc = await admin
    .firestore()
    .collection("apiKeys")
    .doc(sha256(token))
    .get();
  if (!doc.exists) return res.status(401).json({ error: "invalid key" });
  if (doc.data().expiresAt && !(Date.parse(doc.data().expiresAt) > Date.now())) return res.status(401).json({ error: "key expired" });
  req.uid = doc.data().ownerUid;
  req.scopes = doc.data().scopes || [];
  req.hidePrivate = doc.data().hidePrivate === true;
  doc.ref.update({ lastUsedAt: new Date().toISOString() }).catch(() => {});
  next();
}
const requireScope = (s) => (req, res, next) =>
  req.scopes.includes(s) ? next() : res.status(403).json({ error: "missing scope " + s });

function bkt() {
  return admin.storage().bucket();
}
async function readJson(p) {
  const [buf] = await bkt().file(p).download();
  return JSON.parse(buf.toString());
}
async function readText(p) {
  const [buf] = await bkt().file(p).download();
  return buf.toString();
}
const pathFor = (uid, folder, base, ext) =>
  `recordings/${uid}/${folder}/${base}.${ext}`;

// Canonical model (Firestore record of truth, blobs under rec2/). Which
// pipeline serves a request is decided by config/migration.phase, read per
// request: "legacy" until the bucket migration, "frozen" during it,
// "canonical" after. See mixtape-private/docs/migration/plan.md.
let _canon = null;
const canon = () => _canon || (_canon = makeCanonical({ db: admin.firestore(), bucket: bkt(), env: process.env, isOwner }));
const phase = () => canon().readPhase();

// In-flight legacy mutations. A per-write phase read cannot fence a write
// that is already on the wire, so every legacy handler that writes with
// admin rights registers itself here at admission (in a transaction that
// requires phase legacy, or frozen for an admitted webhook) and releases
// itself when done. The migrator's drain step waits for this collection to
// be empty (entries older than the longest function timeout are stale).
const INFLIGHT_MAX_MS = 10 * 60 * 1000;
async function admit(kind, detail, { allowFrozen = false } = {}) {
  const ref = admin.firestore().collection("inflight").doc();
  const ok = await admin.firestore().runTransaction(async (tx) => {
    const ph = await canon().readPhase(tx);
    if (ph !== "legacy" && !(allowFrozen && ph === "frozen")) return false;
    tx.set(ref, { kind, detail: detail || null, startedAt: new Date().toISOString() });
    return true;
  });
  return ok ? () => ref.delete().catch(() => {}) : null;
}
exports._inflight = { INFLIGHT_MAX_MS, admit };

// Under legacy, an id is found by scanning the sidecars; two paths with the
// same id (the 9 known duplicates) are a 409, never a guess.
async function legacyFindById(uid, id) {
  const [files] = await bkt().getFiles({ prefix: `recordings/${uid}/` });
  const hits = [];
  for (const f of files) {
    if (!f.name.endsWith(".json") || f.name.endsWith(".aai.json") || f.name.includes("/_")) continue;
    try {
      const m = await readJson(f.name);
      if (m.id === id) {
        const parts = f.name.split("/");
        hits.push({ folder: parts[2], base: parts.slice(3).join("/").replace(/\.json$/, ""), meta: m });
      }
    } catch {}
  }
  if (hits.length > 1) throw new PatchError(409, "id present at two paths", { paths: hits.map((h) => `${h.folder}/${h.base}`) });
  return hits[0] || null;
}
// Resolves a request to {folder, base} under legacy. Accepts ?id= or
// ?folder=&base=. Writes the error itself and returns null.
async function resolveLegacy(req, res) {
  if (req.query.id) {
    try {
      const h = await legacyFindById(req.uid, String(req.query.id));
      if (!h) { res.status(404).json({ error: "not found" }); return null; }
      return { folder: h.folder, base: h.base, meta: h.meta };
    } catch (e) {
      if (e instanceof PatchError) { res.status(e.status).json({ error: e.message, ...e.extra }); return null; }
      throw e;
    }
  }
  return need(req, res);
}
// Under canonical only ids are addresses; folder/base is gone for good.
function needId(req, res) {
  const id = req.query.id;
  if (!id || typeof id !== "string") { res.status(req.query.folder ? 410 : 400).json({ error: req.query.folder ? "folder/base addressing is gone; use id" : "id required" }); return null; }
  // An id with a slash would address a subdocument (items/<id>/webhooks/...).
  if (!canon().ID_RE.test(id)) { res.status(400).json({ error: "bad id" }); return null; }
  return id;
}
// A recording as the REST API returns it. Share ids are bearer links to the
// transcript: no key needs one, and a reader holding one would keep reading
// through a route this API never sees.
function apiView(d) {
  const { shareId, shareDirty, ...rest } = canon().project(d);
  // `language` is what to read the transcript as; the owner's own pick
  // ("" or "Auto" = detect) is kept apart as languageChoice.
  return { ...rest, language: lib.shownLanguage(d), languageChoice: d.language || "" };
}
// A 500's detail goes to the function log, never to the caller. Storage and
// Firestore errors carry full object paths, and a folder name is exactly the
// part that is private; the public Ask endpoint returned them to anyone.
function send500(res, where, e) {
  console.error(where, String((e && (e.stack || e.message)) || e));
  res.status(500).json({ error: "internal error" });
}
// Serializes a canonical error into an HTTP response.
function sendCanonError(res, e) {
  const status = { "invalid-argument": 400, "not-found": 404, "failed-precondition": 409, unavailable: 503, "permission-denied": 403 }[e.code] || 500;
  if (status === 503) res.set("Retry-After", "60");
  if (status === 500) return send500(res, "canon", e);
  res.status(status).json({ error: e.message, ...(e.extra || {}) });
}
const isCanonError = (e) => e && e.code && typeof e.code === "string" && e.extra !== undefined;

const router = express.Router();
router.use(authKey);
// A key made for someone else (hidePrivate on its document, set by
// tools/create-reader-key.js) never reaches a recording marked private, nor
// the phone's logs. Checked live, so marking a recording private cuts it off
// at once. Only the canonical id addressing gets through.
// A recording in an always-private folder counts as private even before its
// flag is set (config/privacy; see canonical.js).
router.use(async (req, res, next) => {
  // Express routes ignore case and a trailing slash; this check must too.
  const route = req.path.toLowerCase().replace(/\/+$/, "");
  if (!req.hidePrivate || route === "/recordings") return next();
  if (route === "/logs" || typeof req.query.id !== "string" || !req.query.id) return res.status(403).json({ error: "not available to this key" });
  if (!canon().ID_RE.test(req.query.id)) return res.status(404).json({ error: "not found" });
  const s = await canon().docRef(req.uid, req.query.id).get();
  if (!s.exists || canon().isPrivateDoc(s.data(), await canon().alwaysPrivateFolders())) return res.status(404).json({ error: "not found" });
  next();
});

router.get("/recordings", requireScope("read:meta"), async (req, res) => {
  const since = req.query.since ? Date.parse(String(req.query.since)) : 0;
  if ((await phase()) === "canonical") {
    const folders = req.hidePrivate ? await canon().alwaysPrivateFolders() : [];
    const docs = (await canon().list(req.uid, { since })).filter((d) => !(req.hidePrivate && canon().isPrivateDoc(d, folders)));
    const out = docs.map((d) => ({ ...listRow(canon().project(d), d.folder, d.base), transcript_rev: d.current ? d.current.rev : null }));
    out.sort((a, b) => (b.recordedAt || "").localeCompare(a.recordedAt || ""));
    return res.json({ recordings: out });
  }
  if (req.hidePrivate) return res.status(503).json({ error: "not available" });
  const [files] = await bkt().getFiles({ prefix: `recordings/${req.uid}/` });
  const out = [];
  for (const f of files) {
    if (!f.name.endsWith(".json") || f.name.endsWith(".aai.json")) continue;
    if (f.name.includes("/_live/")) continue;
    try {
      const m = await readJson(f.name);
      if (since && Date.parse(m.recordedAt || 0) < since) continue;
      const parts = f.name.split("/"); // recordings/uid/folder/base.json
      out.push(listRow(m, parts[2], parts.slice(3).join("/").replace(/\.json$/, "")));
    } catch {}
  }
  out.sort((a, b) => (b.recordedAt || "").localeCompare(a.recordedAt || ""));
  res.json({ recordings: out });
});

// One listing row, same shape from either pipeline.
function listRow(m, folder, base) {
  return {
        folder,
        base,
        id: m.id,
        recordedAt: m.recordedAt,
        durationSeconds: m.durationSeconds,
        speakers: m.speakers,
        // Auto-detected takes carry what detection found, not "".
        language: lib.shownLanguage(m),
        topic: m.topic || null,
        transcriptStatus: m.transcriptStatus,
        summary: m.summary || null,
        // Filing hints set in the app; absent on anything recorded before
        // they existed, which the archive treats exactly as it did then.
        private: typeof m.private === "boolean" ? m.private : undefined,
        tags: Array.isArray(m.tags) ? m.tags : undefined,
        // Context typed at record time, for the archive's frontmatter.
        note: m.note || undefined,
        place: m.place || undefined,
        inputName: m.inputName || undefined,
        // Attribution, with provenance. green = folder set, and either the
        // owner's presence decided or the speakers named by hand. Naming them
        // is the same work by another route, and older takes were labelled
        // long before meIncluded existed. Mirrors isGreen() in
        // src/attribution.ts — the two must agree, comm-relay reads this flag.
        speaker_labels: m.speakerLabels || undefined,
        owner_letter: m.speakerId || undefined,
        ...ownerAttribution(m),
        speech_model_used: m.speechModelUsed || undefined,
        me_included: m.meIncluded || undefined,
        fields_updated_at: m.fieldsUpdatedAt || undefined,
        green: !!(
          m.folder &&
          m.folder !== "Inbox" &&
          (m.meIncluded ||
            Object.values(m.speakerLabels || {}).some((l) => l && l.by === "user"))
        ),
  };
}

function need(req, res) {
  const { folder, base } = req.query;
  if (!folder || !base) {
    res.status(400).json({ error: "folder and base required" });
    return null;
  }
  return { folder: String(folder), base: String(base) };
}

router.get("/transcript", requireScope("read:transcripts"), async (req, res) => {
  if ((await phase()) === "canonical") {
    const id = needId(req, res); if (!id) return;
    const r = await canon().readArtifact(req.uid, id, "txt", req.query.rev);
    if (!r) return res.status(404).json({ error: "not found" });
    res.set("X-Transcript-Rev", String(r.rev));
    return res.type(req.query.format === "md" ? "text/markdown" : "text/plain").send(r.content.toString());
  }
  const q = await resolveLegacy(req, res);
  if (!q) return;
  try {
    const t = await readText(pathFor(req.uid, q.folder, q.base, "txt"));
    res.type(req.query.format === "md" ? "text/markdown" : "text/plain").send(t);
  } catch {
    res.status(404).json({ error: "not found" });
  }
});

router.get("/utterances", requireScope("read:json"), async (req, res) => {
  if ((await phase()) === "canonical") {
    const id = needId(req, res); if (!id) return;
    const r = await canon().readArtifact(req.uid, id, "aai", req.query.rev);
    if (!r) return res.status(404).json({ error: "not found" });
    res.set("X-Transcript-Rev", String(r.rev));
    return res.type("application/json").send(r.content.toString());
  }
  const q = await resolveLegacy(req, res);
  if (!q) return;
  try {
    res.json(await readJson(pathFor(req.uid, q.folder, q.base, "aai.json")));
  } catch {
    res.status(404).json({ error: "not found" });
  }
});

router.get("/meta", requireScope("read:meta"), async (req, res) => {
  if ((await phase()) === "canonical") {
    const id = needId(req, res); if (!id) return;
    const d = await canon().get(req.uid, id);
    return d ? res.json(apiView(d)) : res.status(404).json({ error: "not found" });
  }
  const q = await resolveLegacy(req, res);
  if (!q) return;
  try {
    const m = await readJson(pathFor(req.uid, q.folder, q.base, "json"));
    res.json({ ...m, ...ownerAttribution(m), speech_model_used: m.speechModelUsed || undefined });
  } catch {
    res.status(404).json({ error: "not found" });
  }
});
// objects inside the bucket; nothing is re-uploaded from anywhere.
router.patch("/meta", requireScope("write:meta"), async (req, res) => {
  const ph = await phase();
  if (ph === "canonical") {
    const id = needId(req, res); if (!id) return;
    try {
      const r = await canon().patch(req.uid, id, req.body || {});
      const { shareId, shareDirty, ...doc } = r.doc;
      return res.json({ applied: r.applied, ...doc });
    } catch (e) {
      if (e instanceof PatchError) return res.status(e.status).json({ error: e.message, ...e.extra });
      if (isCanonError(e)) return sendCanonError(res, e);
      return send500(res, "PATCH /meta", e);
    }
  }
  if (ph !== "legacy") { res.set("Retry-After", "60"); return res.status(503).json({ error: "migration in progress" }); }
  const q = await resolveLegacy(req, res);
  if (!q) return;
  const release = await admit("patch", `${q.folder}/${q.base}`);
  if (!release) { res.set("Retry-After", "60"); return res.status(503).json({ error: "migration in progress" }); }
  res.on("finish", release);
  if (!/^(?!\.)(?!_)[^/\\]{1,80}$/.test(q.folder) || /[/\\]/.test(q.base)) {
    return res.status(400).json({ error: "bad folder or base" });
  }
  const body = req.body || {};
  const oldBase = `recordings/${req.uid}/${q.folder}/${q.base}`;
  let meta, applied = [];
  try {
    const r = await mutateSidecar(oldBase + ".json", async (cur) => {
      if (!cur || !cur.id) throw new PatchError(404, "not found");
      const out = applyPatch(cur, body);
      applied = out.applied;
      // A folder change is not written in place: it is handled below as a
      // move, and only once nothing else is pending on the recording.
      if (applied.includes("folder")) { meta = out.meta; return null; }
      meta = out.meta;
      return out.meta;
    });
    if (!r.saved && !applied.includes("folder")) return res.json({ applied, ...r.meta });
  } catch (e) {
    if (e instanceof PatchError) return res.status(e.status).json({ error: e.message, ...e.extra });
    return send500(res, "PATCH /meta legacy", e);
  }
  try {
    const newFolder = String(meta.folder || q.folder);
    if (applied.includes("folder") && newFolder !== q.folder) {
      // A move while a transcription is pending or running would strand the
      // job: its lock and its webhook both point at the old path, and a
      // second finalize on the new path can submit a second paid job.
      if (meta.transcriptStatus === "pending" || meta.transcriptStatus === "processing") {
        return res.status(409).json({ error: "transcription in progress; move later" });
      }
      const newBase = `recordings/${req.uid}/${newFolder}/${q.base}`;
      // Two recordings may share a base across folders. Never land on one.
      const [destExists] = await bkt().file(newBase + ".json").exists();
      if (destExists) {
        let other = {};
        try { other = await readJson(newBase + ".json"); } catch {}
        if (other.id !== meta.id) {
          return res.status(409).json({ error: "another recording already has that name in that folder" });
        }
      }
      // Copy everything, write the new sidecar, confirm it exists — and only
      // then remove the old objects. At no point is there a moment with no
      // sidecar for this recording.
      if ((await phase()) !== "legacy") return res.status(503).json({ error: "migration in progress" });
      for (const ext of [".m4a", ".txt", ".aai.json"]) {
        const src = bkt().file(oldBase + ext);
        const [exists] = await src.exists();
        if (exists) await src.copy(bkt().file(newBase + ext));
      }
      await bkt().file(newBase + ".json").save(JSON.stringify(meta, null, 2), {
        contentType: "application/json",
      });
      const [written] = await bkt().file(newBase + ".json").exists();
      if (!written) return res.status(500).json({ error: "move did not land; nothing deleted" });
      if ((await phase()) !== "legacy") return res.status(503).json({ error: "migration began mid-move; copies left in place, nothing deleted" });
      for (const ext of [".m4a", ".txt", ".aai.json", ".json"]) {
        await bkt().file(oldBase + ext).delete().catch(() => {});
      }
    }
    res.json({ applied, ...meta, folder: newFolder, base: q.base });
  } catch (e) {
    send500(res, "PATCH /meta legacy move", e);
  }
});

// The phone's write path: same merge, same guards, authenticated as the owner.
// No API key is involved, so a leaked read key still cannot write. Returns the
// merged sidecar so the phone writes the authoritative state locally rather
// than its own guess at it.
exports.patchMeta = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const { folder, base, patch, id } = req.data || {};
  const ph = await phase();
  if (ph === "canonical") {
    if (typeof id !== "string" || !patch || typeof patch !== "object") throw new HttpsError("invalid-argument", "id and patch required");
    try {
      const r = await canon().patch(uid, id, patch);
      return { applied: r.applied, meta: r.doc };
    } catch (e) { throw toHttpsError(e); }
  }
  if (ph !== "legacy") throw new HttpsError("unavailable", "migration in progress");
  const release = await admit("patchMeta", `${folder}/${base}`);
  if (!release) throw new HttpsError("unavailable", "migration in progress");
  try { return await legacyPatchMeta(uid, folder, base, patch); } finally { release(); }
});
async function legacyPatchMeta(uid, folder, base, patch) {
  if (typeof folder !== "string" || typeof base !== "string" || !patch || typeof patch !== "object") {
    throw new HttpsError("invalid-argument", "folder, base and patch required");
  }
  if (!/^(?!\.)(?!_)[^/\\]{1,80}$/.test(folder) || /[/\\]/.test(base)) {
    throw new HttpsError("invalid-argument", "bad folder or base");
  }
  if ("folder" in patch) throw new HttpsError("failed-precondition", "folder changes are not synced yet");
  const path = `recordings/${uid}/${folder}/${base}.json`;
  try {
    let applied = [];
    const r = await mutateSidecar(path, async (cur) => {
      if (!cur || !cur.id) throw new PatchError(404, "not found");
      const out = applyPatch(cur, patch);
      applied = out.applied;
      return out.meta;
    });
    return { applied, meta: r.meta };
  } catch (e) {
    if (e instanceof PatchError) {
      const code = { 400: "invalid-argument", 404: "not-found", 409: "failed-precondition" }[e.status] || "internal";
      throw new HttpsError(code, e.message, e.extra);
    }
    throw new HttpsError("internal", String((e && e.message) || e));
  }
}

function toHttpsError(e) {
  if (e instanceof PatchError) {
    const code = { 400: "invalid-argument", 404: "not-found", 409: "failed-precondition" }[e.status] || "internal";
    return new HttpsError(code, e.message, e.extra);
  }
  if (isCanonError(e)) return new HttpsError(e.code, e.message, e.extra);
  return new HttpsError("internal", String((e && e.message) || e));
}
const authed = (req) => { const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError("unauthenticated", "Sign in required."); return uid; };

// Canonical-only callables (fail with unavailable until cutover).
exports.createRecording = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  try { return await canon().createRecording(uid, req.data || {}); } catch (e) { throw toHttpsError(e); }
});
exports.retranscribe = onCall({ region: "us-central1", secrets: ["ASSEMBLYAI_KEY", "ANTHROPIC_KEY", "TRANSCRIBE_WEBHOOK_SECRET"] }, async (req) => {
  const uid = await ownerOnly(req);
  const { id, opId } = req.data || {};
  try { return await canon().retranscribe(uid, String(id), String(opId || "")); } catch (e) { throw toHttpsError(e); }
});
exports.deleteRecording = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const { id, opId } = req.data || {};
  try { return await canon().deleteRecording(uid, String(id), String(opId || "")); } catch (e) { throw toHttpsError(e); }
});
// Trusted {generation,size,crc32c} of the recording's audio object: the JS
// SDK cannot read crc32c, and the phone must not adopt an object it did not
// write without checking the bytes.
exports.audioDescriptor = onCall({ region: "us-central1" }, async (req) => {
  const uid = await ownerOnly(req);
  const { id } = req.data || {};
  if (typeof id !== "string") throw new HttpsError("invalid-argument", "id required");
  return { audio: await canon().audioDescriptor(uid, id) };
});

router.get("/logs", requireScope("read:meta"), async (req, res) => {
  try {
    const txt = await readText(`recordings/${req.uid}/_logs/log.txt`);
    res.type("text/plain").send(txt);
  } catch {
    res.status(404).json({ error: "no logs uploaded yet" });
  }
});

router.get("/audio", requireScope("read:audio"), async (req, res) => {
  if ((await phase()) === "canonical") {
    const id = needId(req, res); if (!id) return;
    const u = await canon().audioUrl(req.uid, id);
    return u ? res.redirect(302, u) : res.status(404).json({ error: "not found" });
  }
  const q = await resolveLegacy(req, res);
  if (!q) return;
  const p = pathFor(req.uid, q.folder, q.base, "m4a");
  const file = bkt().file(p);
  try {
    // Short-lived signed URL only — never the persistent ?token= download URL,
    // which would keep working after the API key is revoked. Signing needs the
    // runtime service account to have the Token Creator role.
    const [signed] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + 15 * 60 * 1000,
    });
    return res.redirect(302, signed);
  } catch {
    // Until the SA can sign, stream the bytes (auth'd by the bearer key here).
    // Cloud Run caps this at ~32 MiB, so large files need the signed-URL path.
    res.type("audio/mp4");
    file.createReadStream().on("error", () => res.status(404).end()).pipe(res);
  }
});

// Before the REST router, whose private-recording gate would refuse /mcp
// (it carries no ?id=); the MCP tools do the same filtering themselves.
apiApp.use(["/v1/mcp", "/api/v1/mcp"], require("./mcp").makeMcp({ canon, authKey, listRow, apiView, version: "1" }));
apiApp.use(["/v1", "/api/v1"], router);
exports.api = onRequest({ region: "us-central1", invoker: "public" }, apiApp);

// Concatenates a user's audio segments into one m4a (same codec → stream copy).
// Used by live mode (reassemble segments) and the standalone merge feature.
// /tmp is a tmpfs on Cloud Functions, so every byte downloaded here counts
// against this memory limit alongside ffmpeg's own usage. The byte budget
// below is sized against it; raising one without the other trades a clean
// error for an OOM kill.
const MERGE_MAX_BYTES = 1_500_000_000;

// Runs fn over items with at most `limit` in flight. A long recording is
// hundreds of segments; firing them all at once trades one bottleneck for a
// burst of sockets.
async function pooled(items, limit, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) await fn(items[i], i);
    })
  );
}

exports.mergeAudio = onCall(
  { region: "us-central1", memory: "4GiB", timeoutSeconds: 540, secrets: TRANSCRIBE_SECRETS },
  async (req) => {
    const uid = await ownerOnly(req);
    const { segments, dest } = req.data || {};
    if (!Array.isArray(segments) || segments.length < 1 || !dest) {
      throw new HttpsError("invalid-argument", "segments[] and dest required.");
    }
    // Bound the work so a caller can't hand us an unbounded segment list and
    // pin a 1 GiB / 9-minute ffmpeg job (a live recording is well under this).
    if (segments.length > 2000) {
      throw new HttpsError("invalid-argument", "too many segments.");
    }
    const prefix = `recordings/${uid}/`;
    for (const p of segments) {
      if (typeof p !== "string" || !p.startsWith(prefix) || !p.endsWith(".m4a")) {
        throw new HttpsError("permission-denied", "paths must be your own .m4a files.");
      }
    }
    // Admin writes bypass the Storage rules, so the freeze is enforced here:
    // legacy destinations only while legacy, canonical audio (create-only,
    // like the phone's own upload) only once canonical, nothing in between.
    const ph = await phase();
    const legacyDest = typeof dest === "string" && dest.startsWith(prefix) && dest.endsWith(".m4a") && !dest.includes("/_");
    const canonDest = typeof dest === "string" && new RegExp(`^rec2/${uid}/${canon().ID_RE.source.slice(1, -1)}/audio\\.m4a$`).test(dest);
    if (ph !== "legacy" && ph !== "canonical") throw new HttpsError("unavailable", "migration in progress");
    if (ph === "legacy" && !legacyDest) throw new HttpsError("permission-denied", "dest must be your own recording .m4a");
    // The live speaker passes merge what is recorded so far into a scratch file
    // under _live, which is not a recording's audio in either phase.
    const liveDest = typeof dest === "string" && new RegExp(`^recordings/${uid}/_live/[A-Za-z0-9:._-]+/merged\\.m4a$`).test(dest);
    if (ph === "canonical" && !canonDest && !liveDest) throw new HttpsError("permission-denied", "dest must be rec2/<uid>/<id>/audio.m4a");
    const release = ph === "legacy" ? await admit("merge", dest) : () => {};
    if (!release) throw new HttpsError("unavailable", "migration in progress");
    try { return await mergeAdmitted({ uid, segments, dest, ph, canonDest }); } finally { await release(); }
  }
);
async function mergeAdmitted({ uid, segments, dest, ph, canonDest }) {
    const bucket = admin.storage().bucket();

    // No "already exists, skip" shortcut here. dest is the recording's own
    // object, and a failed take leaves a stub there — the first segment that
    // was uploaded before the merge gave up. Treating that as a finished merge
    // reports success, and the caller then marks a 3-minute stub transcribable
    // in place of the hour it stands for.

    // Fail with something readable rather than being OOM-killed mid-ffmpeg.
    let total = 0;
    await pooled(segments, 16, async (p) => {
      const [md] = await bucket.file(p).getMetadata();
      total += Number(md.size || 0);
    });
    if (total > MERGE_MAX_BYTES) {
      throw new HttpsError(
        "invalid-argument",
        `segments total ${Math.round(total / 1e6)}MB, over the ${Math.round(
          MERGE_MAX_BYTES / 1e6
        )}MB merge budget — split the recording.`
      );
    }

    const work = await fsp.mkdtemp(path.join(os.tmpdir(), "merge-"));
    try {
      // Downloading one at a time made the round trips, not the bytes, the
      // cost: a 20-segment hour spent most of a minute waiting. Bounded so a
      // long recording doesn't open hundreds of sockets at once.
      const local = new Array(segments.length);
      await pooled(segments, 8, async (seg, i) => {
        const f = path.join(work, `seg${String(i).padStart(4, "0")}.m4a`);
        await bucket.file(seg).download({ destination: f });
        local[i] = f;
      });
      const out = path.join(work, "merged.m4a");
      // concatAudio's size ratio only catches a segment it was GIVEN failing
      // to merge. It cannot see a segment that is absent from the list: the
      // missing bytes are not in its total either, so the ratio is unchanged.
      // A hole therefore merges clean and lands on dest, which for a
      // recording is create-only and permanent.
      //
      // This count is a backstop, not the main defence: the phone renumbers
      // its segments seg0000..N on upload, so a hole it knows about never
      // reaches here as one. The phone counts those itself and stamps them as
      // audioGaps (LiveStopArgs.lostSegments). What this catches is a caller
      // that sends a list with a hole in it — reported, not refused, since a
      // short merge is still all the audio there is.
      await lib.concatAudio(ffmpegPath, local, out);
      const gaps = lib.segmentGaps(segments);
      // ffmpeg may have run for minutes; the freeze may have begun meanwhile.
      if ((await phase()) !== ph) throw new HttpsError("unavailable", "migration phase changed; merge not written");
      try {
        await bucket.upload(out, {
          destination: dest,
          metadata: { contentType: "audio/mp4" },
          ...(canonDest ? { preconditionOpts: { ifGenerationMatch: 0 } } : {}),
        });
      } catch (e) {
        // A retry after the audio already landed: done, as long as what is
        // there is this take and not a stub.
        if (!canonDest || e.code !== 412) throw e;
        const [md] = await bucket.file(dest).getMetadata();
        if (Number(md.size) < 0.9 * (await fsp.stat(out)).size) throw e;
      }
      if (canonDest) {
        const m = dest.match(/^rec2\/[^/]+\/([^/]+)\/audio\.m4a$/);
        const r = await canon().audioFinalized(uid, m[1]);
        if (r && (r.set || r.stub)) await canon().maybeStart(uid, m[1]);
      }
      return { path: dest, segments: segments.length, gaps };
    } catch (e) {
      throw new HttpsError("internal", String((e && e.message) || e));
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
}

// Letter order is arbitrary: a letter with no public name is "Speaker X",
// never the speakers list by position (which named the wrong person, or a
// second voice after someone already named). A name key is its own name.
function speakerName(s, letter) {
  return (s.speakerMap && s.speakerMap[letter]) || (/^[A-Z]$/.test(letter) ? "Speaker " + letter : letter);
}

// Public-page prompt box: proxies to Anthropic with a server-side key so the
// key is never exposed in the browser. invoker:"public" allows the public page
// (and the hosting /api/ask rewrite) to call it; cors:true handles preflight.
// Questions allowed per share per day. Generous for a reader, useless for
// anyone trying to run up the bill.
const ASK_DAILY_LIMIT = 50;
// All shares together, per day: bounds the bill however many links exist.
const ASK_GLOBAL_DAILY_LIMIT = 200;

exports.askSonnet = onRequest(
  {
    region: "us-central1",
    secrets: ["ANTHROPIC_KEY"],
    cors: true,
    invoker: "public",
    maxInstances: 3,
  },
  async (req, res) => {
    try {
      if (req.method !== "POST") {
        res.status(405).json({ error: "POST only" });
        return;
      }
      const { id, prompt } = req.body || {};
      if (!id || !prompt || typeof prompt !== "string") {
        res.status(400).json({ error: "missing id or prompt" });
        return;
      }
      // Bound per-call cost: cap the user prompt (transcript is already sliced
      // below). Volume abuse still needs a valid share id; App Check / a rate
      // limiter is the fuller fix.
      if (prompt.length > 2000) {
        res.status(413).json({ error: "prompt too long" });
        return;
      }
      if (typeof id !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(id)) {
        res.status(404).json({ error: "share not found" });
        return;
      }
      // This endpoint is public — a share id is the only thing gating it — and
      // every call spends the project's Anthropic budget. Capping the prompt
      // bounds one call; these bound the number of them, per share and in
      // all. Counted in a transaction, so parallel requests cannot all read
      // the same count and all pass.
      const db = admin.firestore();
      const today = new Date().toISOString().slice(0, 10);
      const shareRef = db.doc(`shares/${id}`);
      const quotaRef = db.doc(`askQuota/${today}`);
      const ownerUid = (await shareRef.get().then((x) => x.exists ? x.data().ownerUid : null));
      // A closed link (revoked, or a live link whose take ended) answers
      // nothing, nor does a share made by an account that is not the owner.
      const verdict = !ownerUid || !(await isOwner(ownerUid)) ? { status: 404 } : await db.runTransaction(async (tx) => {
        const [snap, quota] = [await tx.get(shareRef), await tx.get(quotaRef)];
        const d = snap.exists ? snap.data() : null;
        if (!d || d.revoked === true || d.live === false) return { status: 404 };
        const askedToday = d.askDay === today ? d.askCount || 0 : 0;
        const allToday = quota.exists ? quota.data().count || 0 : 0;
        if (askedToday >= ASK_DAILY_LIMIT || allToday >= ASK_GLOBAL_DAILY_LIMIT) return { status: 429 };
        tx.set(shareRef, { askDay: today, askCount: askedToday + 1 }, { merge: true });
        tx.set(quotaRef, { count: allToday + 1 }, { merge: true });
        return { share: d };
      });
      if (verdict.status === 404) {
        res.status(404).json({ error: "share not found" });
        return;
      }
      if (verdict.status === 429) {
        res.status(429).json({ error: "daily question limit reached" });
        return;
      }
      const s = verdict.share;

      const transcript = (s.utterances || [])
        .map((u) => `${speakerName(s, u.speaker)}: ${u.text}`)
        .join("\n");

      const ar = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": process.env.ANTHROPIC_KEY,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 1024,
          messages: [
            {
              role: "user",
              content: `${prompt}\n\n--- TRANSCRIPT ---\n${transcript.slice(0, 100000)}`,
            },
          ],
        }),
      });
      const data = await ar.json();
      if (data.error) {
        res.status(500).json({ error: data.error.message || "anthropic error" });
        return;
      }
      res.json({ answer: data.content?.[0]?.text || "No response." });
    } catch (e) {
      send500(res, "askSonnet", e);
    }
  }
);

// ===== Server-side transcription (runs with the screen off) =================
// A recording's meta .json landing in Storage with transcriptStatus "pending"
// triggers startTranscription, which hands the audio to AssemblyAI with a
// webhook. AAI calls transcriptionWebhook back when done; that writes the
// .txt/.aai.json + updates the meta to "done". The phone just uploads and later
// pulls the finished transcript — no need to keep the app open.
async function saveJson(p, obj) {
  await bkt().file(p).save(JSON.stringify(obj, null, 2), { contentType: "application/json" });
}

// Every sidecar write goes through here: the Mac's PATCH, the phone's callable,
// the transcription starter and the webhook. Read the object with its
// generation, let the caller mutate that exact content, save only if the
// generation is unchanged, and on a precondition failure re-read and retry
// once. Two writers can no longer each read, each decide, and the second
// quietly erase the first — which is how a finished transcription or a
// confirmed label could vanish.
async function mutateSidecar(path, fn, { allowFrozen = false } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = bkt().file(path);
    let meta = {}, generation = 0;
    try {
      const [md] = await file.getMetadata();
      generation = Number(md.generation);
      const [buf] = await file.download({ ifGenerationMatch: generation });
      meta = JSON.parse(buf.toString());
    } catch (e) {
      if (!(e && e.code === 404)) throw e;
    }
    const out = await fn(meta, generation);
    if (out === null) return { meta, generation, saved: false };
    // Admin writes bypass the frozen Storage rules; a handler that read
    // "legacy" at entry and was paused across the freeze must not land.
    const ph = await phase();
    if (ph !== "legacy" && !(allowFrozen && ph === "frozen")) throw new PatchError(503, "migration in progress");
    try {
      await file.save(JSON.stringify(out, null, 2), {
        contentType: "application/json",
        preconditionOpts: { ifGenerationMatch: generation },
      });
      return { meta: out, generation, saved: true };
    } catch (e) {
      if (!(e && e.code === 412)) throw e;
      // Someone wrote in between. Re-read and apply ours over the new state.
    }
  }
  throw new Error("sidecar changed twice during one write; try again");
}


// The loudness overview the phone draws above its play bar, computed as soon
// as a recording's audio lands. It used to be a by-product of the review
// pass only, so a take showed no waveform until it had been reviewed — and
// the waveform is how the owner checks whether any stretch of a long take
// recorded nothing. Covers merged takes too: the merge writes this object.
//
// Its own function because the decode is heavy: a five-hour take becomes a
// ~600 MB temp file, and /tmp is memory in Cloud Functions, so it would not
// survive startTranscription's 512 MiB. Sized like the review, which does
// the same decode. The review still computes levels when they are missing
// or stale, so a failure here only delays the waveform.
exports.computeLevels = onObjectFinalized(
  // Storage-trigger functions must run in the bucket's region (us-east1).
  { region: "us-east1", memory: "2GiB", timeoutSeconds: 540 },
  async (event) => {
    const c = (event.data.name || "").match(/^rec2\/([^/]+)\/([^/]+)\/audio\.m4a$/);
    if (!c || (await phase()) !== "canonical") return;
    const [, uid, id] = c;
    const gen = String(event.data.generation);
    const ref = canon().docRef(uid, id);
    const before = (await ref.get()).data();
    if (before && before.levels && before.levels.gen === gen) return;
    // Decoded before the transaction, not inside it: this can take minutes.
    const voice = require("./voice");
    const wav = await voice.decode(bkt().file(event.data.name));
    let v;
    try { v = voice.levels(wav); } finally { wav.close(); }
    await admin.firestore().runTransaction(async (tx) => {
      const d = (await tx.get(ref)).data();
      // startTranscription fires on this same upload and records the audio
      // on the document in parallel, so d.audio may not be set yet; only a
      // different generation means these levels describe the wrong audio.
      if (!d || d.deletedAt) return;
      if (d.audio && String(d.audio.generation) !== gen) return;
      if (d.levels && d.levels.gen === gen) return;
      tx.update(ref, { levels: { gen, v } });
    });
  }
);

// Fires when a recording's meta .json is finalized. Only new, uploaded, but
// untranscribed recordings ("pending") start a job — re-uploads and the
// "processing"/"done" writes below are ignored, so it never loops or doubles.
exports.startTranscription = onObjectFinalized(
  // Storage-trigger functions must run in the bucket's region (us-east1).
  { region: "us-east1", secrets: TRANSCRIBE_SECRETS, memory: "512MiB", timeoutSeconds: 120 },
  async (event) => {
    const name = event.data.name || "";
    const ph = await phase();
    const c = name.match(/^rec2\/([^/]+)\/([^/]+)\/audio\.m4a$/);
    if (c) {
      if (ph !== "canonical") return; // inert until cutover (migration copies land here first)
      const [, uid, id] = c;
      const r = await canon().audioFinalized(uid, id, event.data.generation);
      if (r && (r.set || r.stub)) await canon().maybeStart(uid, id);
      return;
    }
    if (name.startsWith("rec2/") || name.startsWith("rec2-archive/") || name.startsWith("rec2-quarantine/")) return;
    if (ph !== "legacy") return; // frozen: no new legacy jobs; canonical: legacy is dead
    if (!name.endsWith(".json") || name.endsWith(".aai.json")) return;
    if (name.includes("/_live/") || name.includes("/_logs/")) return;
    const m = name.match(/^recordings\/([^/]+)\/([^/]+)\/(.+)\.json$/);
    if (!m) return;
    const [, uid, folder, base] = m;

    let meta;
    try {
      meta = JSON.parse((await bkt().file(name).download())[0].toString());
    } catch {
      return;
    }
    if (meta.transcriptStatus !== "pending") return;
    // An empty speakers list means "transcribe, count unknown" — diarization
    // runs with no floor and finds its own number. It used to mean "skip",
    // which is why every recording recovered from the cache imported its audio
    // and then silently never transcribed.
    if (!Array.isArray(meta.speakers)) return;

    const m4a = `recordings/${uid}/${folder}/${base}.m4a`;
    const [audioExists] = await bkt().file(m4a).exists();
    if (!audioExists) return; // audio not up yet (m4a normally uploads first)
    const release = await admit("start", `${folder}/${base}`);
    if (!release) return;
    try { await legacyStart({ name, uid, folder, base, meta, m4a }); } finally { release(); }
  }
);
async function legacyStart({ name, uid, folder, base, meta, m4a }) {

    // One job per (recording, transcript revision), keyed by the recording's
    // stable id rather than its path, so a later move cannot create a second
    // identity for the same job. The revision is bumped on the sidecar first,
    // under the generation check, so a concurrent writer cannot race it.
    let revision;
    try {
      const r = await mutateSidecar(name, async (cur) => {
        if (!cur || cur.transcriptStatus !== "pending") return null;
        revision = Number(cur.transcriptRevision || 0) + 1;
        return { ...cur, transcriptRevision: revision, transcriptStatus: "processing",
                 fieldsUpdatedAt: { ...(cur.fieldsUpdatedAt || {}) } };
      });
      if (!r.saved) return; // someone else took it, or it is no longer pending
    } catch (e) {
      console.error("startTranscription claim", base, String((e && e.message) || e));
      return;
    }
    const lockId = sha256(`${uid}:${meta.id}:${revision}`);
    const lockRef = admin.firestore().collection("transcriptions").doc(lockId);
    const acquired = await admin.firestore().runTransaction(async (tx) => {
      if ((await canon().readPhase(tx)) !== "legacy") return false;
      const d = await tx.get(lockRef);
      if (d.exists) return false;
      tx.set(lockRef, {
        uid, folder, base, recordingId: meta.id, revision,
        // Written BEFORE the paid request. If the response is lost we must
        // not resubmit: the webhook will still arrive, carrying this lockId
        // in its URL, and complete the job. Never deleted — a terminal record
        // is what stops a retry from paying twice.
        status: "submitted-unconfirmed",
        createdAt: new Date().toISOString(),
      });
      return true;
    });
    if (!acquired) return;

    try {
      const [signed] = await bkt().file(m4a).getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + 6 * 60 * 60 * 1000,
      });
      const body = { audio_url: signed, speaker_labels: true };
      // The count the owner gave is the count, floor and ceiling: a spare
      // was reliably spent on a cough or a split voice. Mirrors src/transcription.ts.
      if (meta.speakers.length) {
        body.speaker_options = {
          min_speakers_expected: Math.max(1, meta.speakers.length),
          max_speakers_expected: Math.max(1, meta.speakers.length),
        };
      }
      const su = speakerIdentification(meta);
      if (su) body.speech_understanding = su;
      const lang = LANG_CODES[meta.language];
      if (lang) {
        body.language_code = lang;
      } else {
        // Detection beats a wrong pin, and code switching keeps English terms
        // intact inside a French conversation. Mirrors src/transcription.ts.
        body.language_detection = true;
        body.language_detection_options = { code_switching: true };
      }
      // Our own job id travels in the URL (AssemblyAI passes query params
      // through), so the callback can find its lock even when we never got
      // the transcript id back.
      body.webhook_url = `https://${process.env.GCLOUD_PROJECT}.web.app/hooks/transcription?job=${lockId}`;
      body.webhook_auth_header_name = "x-mixtape-secret";
      body.webhook_auth_header_value = process.env.TRANSCRIBE_WEBHOOK_SECRET;

      const created = await (
        await fetch(`${AAI}/transcript`, {
          method: "POST",
          headers: { authorization: process.env.ASSEMBLYAI_KEY, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
      if (!created.id) throw new Error("AAI create failed: " + JSON.stringify(created).slice(0, 200));

      await lockRef.set(
        { transcriptId: created.id, speakers: meta.speakers, language: meta.language || "", status: "processing" },
        { merge: true }
      );
      // transcriptStatus was already set to "processing" when the revision
      // was claimed; nothing to write here, and no stale snapshot to save.
    } catch (e) {
      // The request may or may not have reached AssemblyAI. Keep the lock as
      // the record of that ambiguity; a human or the webhook resolves it.
      const msg = String((e && e.message) || e);
      await lockRef.set({ status: "submit-failed", error: msg.slice(0, 300) }, { merge: true }).catch(() => {});
      try {
        await mutateSidecar(name, async (cur) =>
          cur && Number(cur.transcriptRevision || 0) === revision && cur.transcriptStatus === "processing"
            ? { ...cur, transcriptStatus: "error" }
            : null);
      } catch {}
      console.error("startTranscription", base, msg);
    }
}

// AssemblyAI calls this (via the stable /hooks/transcription hosting rewrite)
// when a job finishes. Writes the transcript back to the owner's storage.
exports.transcriptionWebhook = onRequest(
  { region: "us-central1", secrets: TRANSCRIBE_SECRETS, invoker: "public" },
  async (req, res) => {
    try {
      if (req.method !== "POST") return res.status(405).end();
      if (req.get("x-mixtape-secret") !== process.env.TRANSCRIBE_WEBHOOK_SECRET) {
        return res.status(401).end();
      }
      const transcriptId = req.body && req.body.transcript_id;
      const status = req.body && req.body.status;
      if (!transcriptId) return res.status(400).end();
      if (typeof req.query.id === "string") {
        // Canonical job. The uid travels in the URL too, so the lookup is a
        // direct document read; the lock id is still what authorizes it.
        const ph = await phase();
        if (ph !== "canonical") {
          await canon().recordDeferredWebhook({ uid: String(req.query.uid || ""), id: req.query.id, lockId: String(req.query.job || ""), payload: req.body });
          return res.status(200).json({ ok: true, note: "recorded for replay; phase " + ph });
        }
        const r = await canon().webhook({ uid: String(req.query.uid || ""), id: req.query.id, lockId: String(req.query.job || ""), payload: req.body });
        return res.status(200).json({ ok: true, ...r });
      }
      if (!["legacy", "frozen"].includes(await phase())) {
        // Sealed or canonical: admission is closed. Recorded for the user to
        // see what finished late; never applied to legacy paths again.
        await admin.firestore().collection("legacyWebhooks").doc(`${transcriptId}:${status || "?"}`)
          .set({ receivedAt: new Date().toISOString(), job: req.query.job || null, payload: req.body }, { merge: true });
        return res.status(200).json({ ok: true, note: "legacy admission closed; recorded, not applied" });
      }

      // Our job id comes back in the URL, so a job whose submit response was
      // lost (no transcriptId stored) is still found. transcriptId is the
      // fallback for jobs created before the URL carried it.
      let lockRef = null, job = null;
      const jobId = typeof req.query.job === "string" && /^[0-9a-f]{64}$/.test(req.query.job) ? req.query.job : null;
      if (jobId) {
        const d = await admin.firestore().collection("transcriptions").doc(jobId).get();
        if (d.exists) { lockRef = d.ref; job = d.data(); }
      }
      if (!job) {
        const snap = await admin.firestore().collection("transcriptions")
          .where("transcriptId", "==", transcriptId).limit(1).get();
        if (!snap.empty) { lockRef = snap.docs[0].ref; job = snap.docs[0].data(); }
      }
      if (!job) return res.status(200).json({ ok: true, note: "no matching job" });
      // A 2xx here is deliberate: a 4xx stops AssemblyAI retrying and a 5xx
      // asks for retries of something we have decided not to process.
      if (job.status === "done" || job.status === "error") {
        return res.status(200).json({ ok: true, note: "already final" });
      }
      const release = await admit("webhook", job.recordingId || transcriptId, { allowFrozen: true });
      if (!release) {
        await admin.firestore().collection("legacyWebhooks").doc(`${transcriptId}:${status || "?"}`)
          .set({ receivedAt: new Date().toISOString(), job: req.query.job || null, payload: req.body }, { merge: true });
        return res.status(200).json({ ok: true, note: "legacy admission closed; recorded, not applied" });
      }
      res.on("finish", release);
      await lockRef.set({ transcriptId, status: job.status === "submitted-unconfirmed" ? "processing" : job.status }, { merge: true });
      const metaPath = `recordings/${job.uid}/${job.folder}/${job.base}.json`;
      const prefix = `recordings/${job.uid}/${job.folder}/${job.base}`;

      // Current sidecar, to check this callback is for the live revision. A
      // callback from an older run must not replace a newer transcript.
      let current = {};
      try { current = await readJson(metaPath); } catch {}
      if (job.revision && Number(current.transcriptRevision || 0) !== Number(job.revision)) {
        await lockRef.set({ status: "superseded" }, { merge: true });
        return res.status(200).json({ ok: true, note: "superseded by a newer transcription" });
      }
      // Stable per job: a retried callback must stamp the same instant, or it
      // beats labels the owner set after the first delivery.
      const transcribedAt = job.transcribedAt || new Date().toISOString();
      if (!job.transcribedAt) await lockRef.set({ transcribedAt }, { merge: true });

      // An admitted job may finish during the freeze (the migrator waits
      // for it); nothing legacy lands once canonical.
      const legacyWritable = async () => ["legacy", "frozen"].includes(await phase());
      const patchMeta = async (patch) => {
        const r = await mutateSidecar(metaPath, async (cur) => {
          if (job.revision && Number((cur || {}).transcriptRevision || 0) !== Number(job.revision)) return null;
          return { ...(cur || {}), ...patch };
        }, { allowFrozen: true });
        return r.meta;
      };

      if (status !== "completed") {
        await patchMeta({ transcriptStatus: "error" });
        await lockRef.set({ status: "error" }, { merge: true });
        return res.status(200).json({ ok: true });
      }

      const data = await (
        await fetch(`${AAI}/transcript/${transcriptId}`, {
          headers: { authorization: process.env.ASSEMBLYAI_KEY },
        })
      ).json();
      const utterances = data.utterances || [];
      const speakers = job.speakers || [];
      // AssemblyAI reads the whole transcript for identification; our own pass
      // only sees a sample, so it's the fallback when nothing comes back.
      const identified = acceptSpeakerMapping(
        (((data.speech_understanding || {}).response || {}).speaker_identification || {}).mapping,
        utterances.map((u) => u.text).join(" "),
        speakers
      );
      // Two automatic sources, recorded as such: AssemblyAI's identification
      // when it had per-person evidence, else Claude's guess. Neither is ever
      // "verified" — only the owner confirming on the phone or the Mac is.
      const claudeMap = identified
        ? null
        : await inferSpeakerMap(utterances, speakers, process.env.ANTHROPIC_KEY);
      const speakerMap = identified || claudeMap || null;
      const speakerLabels = {};
      const labelStamps = {};
      for (const [letter, name] of Object.entries(speakerMap || {})) {
        speakerLabels[letter] = { name, by: identified ? "aai" : "claude", at: transcribedAt };
        labelStamps[`speakerLabels.${letter}`] = transcribedAt;
      }
      const text = renderTranscript(utterances, speakers, speakerMap);
      const topic = await inferTopic(text, process.env.ANTHROPIC_KEY);
      const audioDurationSec = data.audio_duration || 0;

      if (!(await legacyWritable())) return res.status(200).json({ ok: true, note: "phase changed; legacy result not written" });
      await bkt().file(prefix + ".txt").save(text, { contentType: "text/plain" });
      await bkt().file(prefix + ".aai.json").save(JSON.stringify(utterances), { contentType: "application/json" });
      let meta = await patchMeta({
        transcriptStatus: "done",
        speakerMap: speakerMap,
        // Re-transcription resets labels: letters can change between runs.
        // Stamped with the job's own time so the phone's merge sees the reset
        // as newer than labels made against the previous run.
        speakerLabels,
        speakerId: null,
        fieldsUpdatedAt: { ...(current.fieldsUpdatedAt || {}), ...labelStamps, speakerId: transcribedAt },
        topic: topic,
        aaiTranscriptId: transcriptId,
        // What AssemblyAI says it ran, read from the job — never assumed.
        speechModelUsed: data.speech_model || data.speech_model_used || null,
        audioDurationSec,
        transcribedAt,
        estCostUsd: (audioDurationSec / 3600) * AAI_RATE_PER_HOUR,
        // Record what the audio actually was, so it stops saying "Auto".
        ...(job.language && LANG_CODES[job.language]
          ? {}
          : data.language_code
            ? { language: LANG_NAMES[data.language_code] || data.language_code }
            : {}),
      });
      // A cap-stopped take reports durationSeconds 0 from the phone; AAI's
      // measured audio length is ground truth, so backfill it server-side.
      if (!meta.durationSeconds && audioDurationSec) {
        meta = await patchMeta({ durationSeconds: Math.round(audioDurationSec) });
      }

      if (meta.shareId) {
        // meta came out of the uploaded sidecar, so shareId is whatever the
        // client put there — and this runs with admin rights, which bypass the
        // Firestore rules. Without an ownership check anyone who knows one of
        // someone else's /r/<id> links could name it here and have their own
        // transcript published in its place.
        const shareRef = admin.firestore().doc(`shares/${meta.shareId}`);
        const shareSnap = await shareRef.get().catch(() => null);
        const ownsShare =
          shareSnap && shareSnap.exists && shareSnap.data().ownerUid === job.uid;
        if (ownsShare) {
          await shareRef
            .set(
              {
                utterances,
                speakerMap: speakerMap,
                topic: topic,
                durationSeconds: meta.durationSeconds || 0,
                speakers,
                language: meta.language || "",
              },
              { merge: true }
            )
            .catch(() => {});
        } else {
          console.warn(
            `share ${meta.shareId} not owned by ${job.uid} — not updating`
          );
        }
      }
      await lockRef.set({ status: "done" }, { merge: true }).catch(() => {});
      res.status(200).json({ ok: true });
    } catch (e) {
      send500(res, "transcriptionWebhook", e);
    }
  }
);


// Repairs what a crash between steps leaves behind: starts pending
// recordings whose audio is up, turns a claim that never got its POST
// response into needs-review, and polls jobs whose webhook never came.
exports.transcriptionSweep = onSchedule(
  { region: "us-central1", schedule: "every 15 minutes", secrets: TRANSCRIBE_SECRETS, timeoutSeconds: 300 },
  async () => {
    const ph = await phase();
    if (ph !== "legacy") { console.log(JSON.stringify(await canon().sweepAll())); return; }
    const release = await admit("sweep", null);
    if (!release) return;
    try { console.log(JSON.stringify(await legacySweep())); } finally { await release(); }
  }
);

// Legacy repair: the sidecar is marked processing BEFORE the lock exists, so
// a crash in between leaves a recording no finalize will ever pick up again.
// A processing sidecar older than 10 minutes with no lock for its revision
// goes back to pending (nothing was paid for). Also reports every
// non-terminal lock, which is what the migration's drain step reads.
async function legacySweep() {
  const [files] = await bkt().getFiles({ prefix: "recordings/" });
  const reset = [], open = [];
  for (const f of files) {
    if (!f.name.endsWith(".json") || f.name.endsWith(".aai.json") || f.name.includes("/_")) continue;
    let m;
    try { m = await readJson(f.name); } catch { continue; }
    if (m.transcriptStatus !== "processing" || !m.id) continue;
    const uid = f.name.split("/")[1];
    const rev = Number(m.transcriptRevision || 0);
    const lock = await admin.firestore().collection("transcriptions").doc(sha256(`${uid}:${m.id}:${rev}`)).get();
    if (lock.exists) { if (!["done", "error", "superseded"].includes(lock.data().status)) open.push({ id: m.id, status: lock.data().status }); continue; }
    if (Date.now() - Date.parse(f.metadata.updated || 0) < 10 * 60 * 1000) continue;
    try {
      await mutateSidecar(f.name, async (cur) =>
        cur && cur.transcriptStatus === "processing" && Number(cur.transcriptRevision || 0) === rev ? { ...cur, transcriptStatus: "pending" } : null);
      reset.push(m.id);
    } catch (e) { open.push({ id: m.id, error: String((e && e.message) || e) }); }
  }
  return { reset, open };
}

// The review step after each transcription (review.js): voice match, content
// check, merge suggestions, red on contradiction. Publishing sets reviewDue;
// this runs it once per due marker, and the sweep retries what failed.
let _review = null;
const reviewer = () => _review || (_review = makeReview({ db: admin.firestore(), bucket: bkt(), env: process.env, canon: canon() }));
// One review per instance: a two-hour recording decodes to ~440 MB.
const REVIEW_OPTS = { region: "us-central1", memory: "4GiB", cpu: 2, concurrency: 1, timeoutSeconds: 540, secrets: ["ANTHROPIC_KEY"] };
exports.reviewRecording = onDocumentWritten({ ...REVIEW_OPTS, document: "recordings/{uid}/items/{id}" }, async (event) => {
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if (!after || !after.reviewDue || JSON.stringify(after.reviewDue) === JSON.stringify(before && before.reviewDue)) return;
  console.log(JSON.stringify({ review: event.params.id, out: reviewLog(await reviewer().reviewOne(event.params.uid, event.params.id, after.reviewDue)) }));
});
exports.reviewSweep = onSchedule({ ...REVIEW_OPTS, schedule: "every 30 minutes" }, async () => {
  if ((await phase()) !== "canonical") return;
  console.log(JSON.stringify({ reviewSweep: (await reviewer().sweep()).map(([id, r]) => [id, typeof r === "string" ? "error" : reviewLog(r)]) }));
});
// Logs carry counts, never names, quotes or folders: Cloud Logging keeps
// them for private recordings too.
function reviewLog(r) {
  if (!r || r.skipped) return r;
  return { rev: r.rev, labels: Object.keys(r.labels || {}).length, flagged: !!r.flag, folderSuggested: !!r.folder };
}
