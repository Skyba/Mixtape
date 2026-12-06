import { NativeModule, requireNativeModule } from "expo";

/** One audio input as the system sees it, USB dongles included. */
export type AudioInput = {
  id: number;
  name: string;
  type: string;
  external: boolean;
  channels: number[];
};

/**
 * What this device's own MediaRecorder reports for amplitude, measured rather
 * than inferred. `samples` are raw 0..32767 peaks, one per 200ms, with -1 for
 * a read that threw. All zeroes means the hardware genuinely reports nothing
 * and a live meter needs a different capture API; non-zero means expo-audio's
 * -160.0 is a wrapper problem and a meter is cheap.
 */
export type MicProbe = {
  samples: number[];
  max: number;
  nonZero: number;
  threw: string | null;
  error: string | null;
  bytes: number;
  sdk: number;
  device: string;
  /** The probe's own file decoded by measureAudio, dBFS per second: a
   *  self-test of chunk measurement. Absent on builds without it. */
  fileDb?: number[] | null;
  fileError?: string | null;
};

/** A finished audio file's loudness: mean square per window, the last one
 *  partial (lastMs long). */
export type AudioMeasure = { ms: number[]; windowMs: number; lastMs: number };

type MixtapeWakelockEvents = {
  onRecordingSilenced: (event: { silenced: boolean }) => void;
  onSegmentDue: (event: { token: number }) => void;
  onStopRequested: (event: {}) => void;
  onMeterTick: (event: {}) => void;
};

declare class MixtapeWakelockModule extends NativeModule<MixtapeWakelockEvents> {
  acquire(): void;
  release(): void;
  listInputs(): AudioInput[];
  startSilenceWatch(): void;
  stopSilenceWatch(): void;
  scheduleSegment(delayMs: number, token: number): void;
  cancelSegment(): void;
  startTakeService(text: string): Promise<boolean>;
  updateTakeService(text: string): void;
  stopTakeService(): void;
  isTakeServiceRunning(): boolean;
  hasActivity(): boolean;
  consumeStopRequest(): boolean;
  probeMicLevels(durationMs: number): Promise<MicProbe>;
  measureAudio(uri: string, windowMs: number): Promise<AudioMeasure & { error?: string }>;
  startCallMic(inputId: number): boolean;
  stopCallMic(): void;
  recordingInput(): { id: number; name: string; type: string } | null;
}

const mod = (() => {
  try {
    return requireNativeModule<MixtapeWakelockModule>("MixtapeWakelock");
  } catch {
    return null;
  }
})();

export function acquireWakelock(): void {
  try {
    mod?.acquire();
  } catch {}
}

export function releaseWakelock(): void {
  try {
    mod?.release();
  } catch {}
}

/** Empty on an older build that predates the native listInputs function. */
export function listAudioInputs(): AudioInput[] {
  try {
    return mod?.listInputs() ?? [];
  } catch {
    return [];
  }
}

/**
 * Types that exist to be a microphone. A USB receiver or dongle is here, and
 * so is a wired one: a mic on a USB-C-to-3.5mm adapter (or a headset jack)
 * reports TYPE_WIRED_HEADSET, not a USB type, and was being ignored.
 */
const MIC_TYPES = ["usb", "usb-headset", "usb-accessory", "wired"];

/**
 * The input to prefer automatically, or null to stay on the phone's own mic.
 *
 * Only devices whose purpose is a microphone count. Bluetooth earbuds and
 * speakers report themselves as external inputs and were being selected over
 * the built-in mic — a Bluetooth speaker is not a microphone worth recording a
 * conversation on, and SCO quality is far below the phone's own. Anything else
 * is a deliberate choice, so it is offered rather than taken automatically:
 * a Bluetooth mic is used only when its name is in `btChosen`, the devices
 * picked on the Record screen. A wired or USB mic still wins over it.
 */
export function externalInput(btChosen: string[] = []): AudioInput | null {
  const all = listAudioInputs();
  return (
    all.find((i) => MIC_TYPES.includes(i.type)) ??
    all.find((i) => isBluetooth(i.type) && btChosen.includes(i.name)) ??
    null
  );
}

/** Bluetooth inputs: classic headset (call-quality SCO) and LE Audio. */
export function isBluetooth(type: string): boolean {
  return type === "bluetooth" || type === "ble";
}

/** True when the installed build can route to a Bluetooth mic. */
export function hasCallMic(): boolean {
  return typeof (mod as any)?.startCallMic === "function";
}

/** Asks Android to bring the headset's mic up. False when it would not. */
export function startCallMic(inputId: number): boolean {
  try {
    return hasCallMic() ? !!mod!.startCallMic(inputId) : false;
  } catch {
    return false;
  }
}

/** Puts the headset back in music mode; harmless when nothing was asked. */
export function stopCallMic(): void {
  try {
    if (hasCallMic()) mod!.stopCallMic();
  } catch {}
}

/** The input the take is really on, as Android routed it; null if unknown. */
export function recordingInput(): { id: number; name: string; type: string } | null {
  try {
    return typeof (mod as any)?.recordingInput === "function" ? mod!.recordingInput() : null;
  } catch {
    return null;
  }
}

/** Everything the recorder could be pointed at, for manual selection. */
export function selectableInputs(): AudioInput[] {
  return listAudioInputs();
}

/**
 * Calls back when Android starts or stops feeding this app silence instead of
 * microphone audio — which is what happens when a VoIP call takes the mic, and
 * which is otherwise invisible: the take keeps running and writes an empty
 * file. No-ops on Android below 10 and on a build predating the native
 * function. Returns an unsubscribe.
 */
export function watchSilence(
  onChange: (silenced: boolean) => void
): () => void {
  if (!mod) return () => {};
  let sub: { remove(): void } | undefined;
  try {
    sub = mod.addListener("onRecordingSilenced", (e) => onChange(e.silenced));
    mod.startSilenceWatch();
  } catch {
    sub?.remove();
    return () => {};
  }
  return () => {
    try {
      mod.stopSilenceWatch();
    } catch {}
    sub?.remove();
  };
}

/** True when the installed build has the native segment timer. */
export function hasNativeSegmentTimer(): boolean {
  return typeof (mod as any)?.scheduleSegment === "function";
}

/**
 * Asks for one onSegmentDue event in `delayMs`. Runs on a native thread, so
 * unlike setTimeout it still fires with the app backgrounded. One-shot: re-arm
 * it when the next segment is actually recording, so a late tick cannot queue
 * a burst of rolls behind it. Returns false when the build predates it.
 */
export function scheduleSegment(delayMs: number, token: number): boolean {
  try {
    if (!hasNativeSegmentTimer()) return false;
    mod!.scheduleSegment(Math.max(0, Math.round(delayMs)), token);
    return true;
  } catch {
    return false;
  }
}

export function cancelSegment(): void {
  try {
    mod?.cancelSegment();
  } catch {}
}

/** Subscribes to the native segment tick. Returns an unsubscribe. */
export function onSegmentDue(cb: (token: number) => void): () => void {
  if (!mod) return () => {};
  try {
    const sub = mod.addListener("onSegmentDue", (e) => cb(e.token));
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

/**
 * Starts the app's own microphone foreground service, held for the whole take
 * so that restarting the recorder at a segment boundary in the background is
 * not silenced. Call it with the app on screen. Resolves false on a build that
 * predates it or when Android refused it; expo-audio's own service is then
 * the only one, as before.
 */
export async function startTakeService(text: string): Promise<boolean> {
  try {
    if (typeof (mod as any)?.startTakeService !== "function") return false;
    return await Promise.race([
      mod!.startTakeService(text),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
    ]);
  } catch {
    return false;
  }
}

export function updateTakeService(text: string): void {
  try {
    (mod as any)?.updateTakeService?.(text);
  } catch {}
}

export function stopTakeService(): void {
  try {
    (mod as any)?.stopTakeService?.();
  } catch {}
}

/** Whether the app has an activity; null on a build without the function. */
export function hasActivity(): boolean | null {
  try {
    const f = (mod as any)?.hasActivity;
    return typeof f === "function" ? !!f.call(mod) : null;
  } catch {
    return null;
  }
}

/**
 * A clock for durations: Android's elapsedRealtime, which counts sleep and
 * ignores wall-clock changes. A build that predates it gets Date.now(). The
 * choice is fixed per process, so readings from one take always compare.
 */
const elapsedFn: (() => number) | null = (() => {
  try {
    const f = (mod as any)?.elapsedRealtime;
    if (typeof f !== "function" || typeof f.call(mod) !== "number") return null;
    return () => f.call(mod) as number;
  } catch {
    return null;
  }
})();
export function monotonicMs(): number {
  if (elapsedFn) {
    try {
      return elapsedFn();
    } catch {}
  }
  return Date.now();
}

/** Whether the notification's Stop was tapped since the last call. */
export function consumeStopRequest(): boolean {
  try {
    return !!(mod as any)?.consumeStopRequest?.();
  } catch {
    return false;
  }
}

/** The notification's Stop & save. Returns an unsubscribe. */
export function onStopRequested(cb: () => void): () => void {
  if (!mod) return () => {};
  try {
    const sub = mod.addListener("onStopRequested", () => cb());
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

/**
 * Records for `durationMs` on its own MediaRecorder and reports the raw
 * amplitude readings. Takes the microphone, so it cannot run during a take —
 * that returns `error` rather than hiding it. Null on a build without it.
 */
export async function probeMicLevels(
  durationMs = 5000
): Promise<MicProbe | null> {
  try {
    if (typeof (mod as any)?.probeMicLevels !== "function") return null;
    return await mod!.probeMicLevels(durationMs);
  } catch (e) {
    return {
      samples: [],
      max: 0,
      nonZero: 0,
      threw: null,
      error: String(e),
      bytes: 0,
      sdk: 0,
      device: "",
    };
  }
}

/**
 * A native clock for sampling the recorder's level, which keeps ticking with
 * the screen off where a JS interval is paused. Returns an unsubscribe that
 * also stops the clock. A no-op on a build that predates it, where screen-off
 * stretches simply stay unsampled.
 */
export function meterTick(intervalMs: number, cb: () => void): () => void {
  const m = mod as any;
  if (typeof m?.startMeterTick !== "function") return () => {};
  let sub: { remove(): void } | undefined;
  try {
    sub = m.addListener("onMeterTick", () => cb());
    m.startMeterTick(Math.round(intervalMs));
  } catch {
    sub?.remove();
    return () => {};
  }
  return () => {
    try {
      m.stopMeterTick();
    } catch {}
    sub?.remove();
  };
}

/**
 * Decodes a finished audio file natively and returns its loudness per window.
 * Null on a build without the function or when decoding failed; the reason
 * goes to onError so the caller can log it.
 */
export async function measureAudio(
  uri: string,
  windowMs: number,
  onError?: (why: string) => void
): Promise<AudioMeasure | null> {
  try {
    if (typeof (mod as any)?.measureAudio !== "function") return null;
    const r = await mod!.measureAudio(uri, Math.round(windowMs));
    if (r.error || !Array.isArray(r.ms)) {
      onError?.(r.error ?? "no data");
      return null;
    }
    return r;
  } catch (e) {
    onError?.(String(e));
    return null;
  }
}
