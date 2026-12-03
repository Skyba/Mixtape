// Regressions for defects found in the December 2026 audit. Each test fails
// against the code as it was, so it pins the fix rather than the behaviour.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const crypto = require("crypto");
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: "demo-mixtape", storageBucket: "demo-mixtape.appspot.com" });
process.env.GCLOUD_PROJECT = "demo-mixtape";
const m = require("../index.js");
const lib = require("../lib.js");
const admin = require("firebase-admin");
const db = admin.firestore();

const UID = "regowner";
const tok = (n) => "mxt_live_" + String(n).repeat(48).slice(0, 48);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const seg = (i) => `recordings/${UID}/_live/take1/seg${String(i).padStart(4, "0")}.m4a`;

async function serve(fn) {
  const app = express();
  app.use(express.json());
  app.use((req, res) => fn(req, res));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
test.after(() => admin.app().delete());

// concatAudio's size ratio cannot see a segment missing from its input: the
// bytes are absent from its total too, so 39 of 40 segments merges at ~0.995
// and sails past the 0.97 floor. The hole has to be counted by index.
test("a hole in the segment list is counted, not silently merged away", () => {
  assert.equal(lib.segmentGaps([0, 1, 2, 3].map(seg)), 0, "contiguous from zero");
  assert.equal(lib.segmentGaps([0, 1, 3].map(seg)), 1, "one interior hole");
  assert.equal(lib.segmentGaps([0, 1, 3, 4, 6].map(seg)), 2, "two interior holes");
  assert.equal(lib.segmentGaps([5, 6, 7].map(seg)), 5, "a chain that does not start at zero lost its head");
  assert.equal(lib.segmentGaps(["recordings/x/whatever.m4a"]), null, "an unknown layout is never reported intact");
  assert.equal(lib.segmentGaps([]), null);
});

// With speaker_identification on, AssemblyAI keys utterances by NAME while
// the mapping stays keyed by LETTER. anonymiseUnlisted used to pick the first
// letter not among the utterance keys — and with no letters there at all that
// is "A", the letter the mapping was about to bind to a real participant. Every
// line of the unlisted voice then rendered under that participant's name.
test("an unlisted voice never takes a letter the identification mapping owns", () => {
  const utterances = [
    { speaker: "Basile", text: "hello" },
    { speaker: "Tyler", text: "I disagree completely" },
  ];
  const mapping = { A: "Basile", B: "Tyler" };
  const out = lib.anonymiseUnlisted(utterances, ["Basile", "Erica"], mapping);
  const tyler = out[1].speaker;
  assert.notEqual(tyler, "A", "must not collide with Basile's letter");
  assert.notEqual(tyler, "B");
  assert.equal(out[0].speaker, "Basile", "a listed name is left alone");
  assert.match(tyler, /^[C-Z]$/, "anonymised to a letter nobody holds");
});

// Every other /v1 route had a requireScope; this one had none, so a key with
// no read scope at all still read the whole catalogue, GPS included.
test("GET /v1/recordings requires read:meta like every other route", async () => {
  await db.doc("config/migration").set({ phase: "canonical" });
  await db.doc(`apiKeys/${sha(tok(4))}`).set({ ownerUid: UID, scopes: ["write:meta"] });
  await db.doc(`apiKeys/${sha(tok(5))}`).set({ ownerUid: UID, scopes: [] });
  await db.doc(`apiKeys/${sha(tok(6))}`).set({ ownerUid: UID, scopes: ["read:meta"] });
  const s = await serve(m.api);
  const get = (n) => fetch(s.url + "/v1/recordings", { headers: { authorization: "Bearer " + tok(n) } });
  try {
    assert.equal((await get(4)).status, 403, "a write-only key reads no metadata");
    assert.equal((await get(5)).status, 403, "a zero-scope key reads nothing");
    assert.equal((await get(6)).status, 200, "a read:meta key still works");
  } finally { s.close(); }
});

// Waveforms used to appear only after the review pass. They are now computed
// when the audio lands, from the real decoded file: 3 s of silence then 3 s
// of tone must draw quiet-then-loud, which a stubbed field could not.
test("uploaded audio gets its waveform at once, and it reflects the audio", async () => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const { execFileSync } = require("child_process");
  const ffmpegPath = require("ffmpeg-static");
  await db.doc("config/migration").set({ phase: "canonical" });
  const ID = "2026-12-03T10:00:00.000Z";
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lv-")), "a.m4a");
  execFileSync(ffmpegPath, ["-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3:sample_rate=16000",
    "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1", "-c:a", "aac", f]);
  const name = `rec2/${UID}/${ID}/audio.m4a`;
  const [file] = await admin.storage().bucket().upload(f, { destination: name });
  const gen = String(file.metadata.generation);
  const ref = db.collection("recordings").doc(UID).collection("items").doc(ID);
  // As in production, the document may not record the audio yet.
  await ref.set({ uid: UID, id: ID, deletedAt: null, status: "none" });
  await m.computeLevels.run({ data: { name, generation: gen } });
  const lv = (await ref.get()).data().levels;
  assert.equal(lv.gen, gen);
  assert.equal(lv.v.length, 400);
  const ALPHA = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  const avg = (s) => [...s].reduce((n, ch) => n + ALPHA.indexOf(ch), 0) / s.length;
  const quiet = avg(lv.v.slice(20, 180)), loud = avg(lv.v.slice(220, 380));
  assert.ok(quiet < 5, `the silent half reads quiet (${quiet})`);
  assert.ok(loud > 40, `the tone reads loud (${loud})`);

  // Audio that is not the document's own is never described.
  await ref.update({ levels: null, audio: { generation: "999" } });
  await m.computeLevels.run({ data: { name, generation: gen } });
  assert.equal((await ref.get()).data().levels, null);
});

// The folder suggestion is written where a hidePrivate key can read it, so a
// private recording must contribute neither its folder name nor its topics to
// what the model is shown. The one-voice rule for "self" must survive that
// filter: "self" is always private, and filtering first switched the rule off.
test("folder suggestions never see private recordings, and one voice still finds self", () => {
  const { folderCandidates } = require("../review.js");
  const docs = [
    { folder: "work", topic: "Quarterly planning" },
    { folder: "therapy", topic: "Session about my father", private: true },
    { folder: "self", topic: "Morning thoughts", private: true },
    { folder: "Inbox", topic: "Unsorted" },
  ];
  const { folders, hasSelf } = folderCandidates(docs, (d) => d.private === true);
  assert.deepEqual(Object.keys(folders), ["work"]);
  assert.equal(JSON.stringify(folders).includes("father"), false, "no private topic reaches the prompt");
  assert.equal(hasSelf, true, "the one-voice rule still knows self is in use");
  assert.equal(folderCandidates([{ folder: "work" }], () => false).hasSelf, false);
});
