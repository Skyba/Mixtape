/**
 * The one place an error becomes words for the owner: what happened and what
 * to do. Firebase, callable and server (CanonError, PatchError) codes and the
 * raw strings they carry never reach a screen as they are.
 */
const RULES: [RegExp, string][] = [
  [/tombstoned/i, "This recording was deleted on another device, so the cloud no longer takes changes to it."],
  [/^not found$|recording not found in the cloud/i, "The cloud has no copy of this recording: it was deleted, or never finished uploading."],
  [/no sidecar for/i, "This recording is no longer on the phone (it was deleted)."],
  [/not the owner/i, "You are signed in with an account that does not own these recordings. Sign in with the owner account in Settings."],
  [/^no audio$/i, "The audio has not reached the cloud yet. It is transcribed by itself once the upload finishes."],
  [/phase is|migration in progress|migration phase changed/i, "The cloud is being updated. Try again in a few minutes."],
  [/could not check AssemblyAI/i, "AssemblyAI could not be asked whether the earlier job is still running, so nothing new was started (to avoid paying twice). Try again later."],
  [/fieldsUpdatedAt\.\S+ is in the future/i, "The phone's clock is ahead of the real time, so the cloud refused this edit. Turn on automatic date and time, then discard the edit and make it again."],
  [/transcript was re-run since/i, "The transcript was made again after this name was given, so the letter may now be another voice. Discard the edit and name the voices on the new transcript."],
  [/would be assigned to two letters/i, "That name is already on another voice. Discard this edit, then fix the names."],
  [/bad value for|bad label for|bad letter|not a client-editable field|must be a parseable time/i, "The cloud cannot store this edit in the form it was made. Discard it."],
  [/folder changes are not synced yet/i, "The cloud did not accept a folder change. Discard it and move the recording again."],
  [/missing or insufficient permissions/i, "The cloud refused access. Sign out and in again (Settings), then retry."],
  [/client is offline|network request failed|network ?error|failed to fetch|ERR_NETWORK|timeout of \d+ms/i, "No connection to the server. Try again when you are online."],
];

/** Refusals that sending again can never fix: offer Discard, not a retry. */
export function isPermanentRefusal(reason: string): boolean {
  return /tombstoned|is in the future|re-run since|two letters|bad value|bad label|bad letter|client-editable|parseable time|folder changes/i.test(reason);
}

export function friendlyError(e: any): string {
  if (e && e.plain === true) return String(e.message);
  const code = String(e?.code ?? "").replace(/^(functions|firestore|storage|auth)\//, "");
  const msg = String(e?.message ?? e ?? "");
  if (e && e.awakeTimeout === true) return "The server did not answer in time. It may still have done it: wait a minute and check before trying again.";
  for (const [re, text] of RULES) if (re.test(msg)) return text;
  switch (code) {
    case "not-found": return "The cloud has no copy of this recording: it was deleted, or never finished uploading.";
    case "unauthenticated": return "You are not signed in. Sign in (Settings), then try again.";
    case "permission-denied": return "The cloud refused access. Sign out and in again (Settings), then retry.";
    case "unavailable": return "No connection to the server, or it is busy. Try again in a minute.";
    case "deadline-exceeded": return "The server did not answer in time. It may still have done it: wait a minute and check before trying again.";
    // A callable with no network fails as a bare "internal".
    case "internal": return msg && !/^internal$/i.test(msg)
      ?"The server failed while doing this. Try again later; if it keeps failing, send the log from Settings."
      : "No connection to the server. Try again when you are online.";
    case "invalid-argument":
    case "failed-precondition": return "The cloud refused this. Try again later; if it keeps failing, send the log from Settings.";
    case "resource-exhausted": return "The server is over its limit right now. Try again later.";
  }
  return msg || "Something went wrong.";
}

/**
 * Why a transcription failed, from the server's last attempt, in words; and
 * whether trying again can help. AssemblyAI's own text is kept short and
 * stripped of links (a signed audio URL must not be shown or copied).
 */
export function transcriptionFailure(raw?: string): { text: string; retry: boolean } {
  let err = String(raw ?? "").trim();
  const inner = err.match(/^AAI create failed: (.*)$/s);
  if (inner) { try { err = String(JSON.parse(inner[1])?.error ?? inner[1]); } catch { err = inner[1]; } }
  err = err.replace(/https?:\/\/\S+/g, "[link]");
  if (!err) return { text: "Transcription failed. Try again; if it fails again, send the log from Settings.", retry: true };
  if (/too long|longer than|maximum.{0,20}(duration|length)|(duration|length).{0,30}(exceed|limit|maximum)/i.test(err))
    return { text: "The recording is longer than AssemblyAI accepts (10 hours). Trying again fails the same way: split it on a computer, then transcribe the parts.", retry: false };
  if (/does not appear to contain audio|no spoken|contain(s)? no|too short|transcod|could not be decoded|unsupported|invalid audio|file is empty|empty file/i.test(err))
    return { text: "AssemblyAI could not read speech from this audio (it may be silent, too short or damaged). Trying again gives the same result.", retry: false };
  if (/not finished after 24 h/i.test(err))
    return { text: "AssemblyAI did not finish the job within a day. Transcribe again to start a new one.", retry: true };
  if (/balance|quota|insufficient|credit|payment|billing/i.test(err))
    return { text: "AssemblyAI refused the job because of the account (balance or limit). Fix the AssemblyAI account, then transcribe again.", retry: true };
  if (/unauthori[sz]ed|invalid api key|authentication/i.test(err))
    return { text: "AssemblyAI refused the server's key. Transcribing again fails until the key on the server is fixed.", retry: false };
  return { text: `AssemblyAI said: "${err.slice(0, 140)}". Try again; if it fails the same way, the audio itself is the problem.`, retry: true };
}
