import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

/**
 * One 30-second stretch of the take.
 *  level  0 (silent) .. 1 (loud), or null when nothing was sampled: the screen
 *         was off, and React Native does not run timers in the background.
 *  cut    Android cut the microphone at some point in it (isClientSilenced).
 *  dead   every sample was digital zero: the recorder is writing pure silence,
 *         which a real room never produces.
 *  phoneMic  recorded on the phone's own mic although another was chosen
 *         (a Bluetooth mic out of range, a dongle that failed).
 */
export type Bucket = { level: number | null; cut: boolean; dead: boolean; phoneMic?: boolean };
/** recent: the last reads, oldest first, on the same clock as `at` (now). */
export type NowLevel = { level: number | null; cut: boolean; recent?: { level: number; db: number; at: number }[]; at?: number };

const BAR_MAX = 8; // dp per bucket until the strip is full
const BAR_MIN = 1; // narrowest bar that still draws; past it, buckets merge for display
const HEIGHT = 36;
const WAVE_H = 56;

const COLOR = { ok: "#10b981", quiet: "#4b5563", unknown: "#374151", cut: "#ef4444", dead: "#f59e0b", phone: "#3b82f6" };

/** Several buckets shown as one bar, once even 1 dp bars would not fit. */
function merge(bs: Bucket[]): Bucket {
  const lv = bs.map((b) => b.level).filter((l): l is number => l != null);
  return {
    level: lv.length ? lv.reduce((a, b) => a + b, 0) / lv.length : null,
    cut: bs.some((b) => b.cut),
    dead: bs.some((b) => b.dead),
    phoneMic: bs.some((b) => b.phoneMic),
  };
}

function color(b: Bucket): string {
  if (b.cut) return COLOR.cut;
  if (b.dead) return COLOR.dead;
  if (b.level == null) return COLOR.unknown;
  if (b.level < 0.15) return COLOR.quiet;
  return b.phoneMic ? COLOR.phone : COLOR.ok;
}

const BUCKET_S = 30;
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** What one bar means, for the line shown when it is tapped. */
function explain(b: Bucket, fromS: number, toS: number): string {
  const when = `${clock(fromS)}–${clock(toS)}`;
  if (b.cut) return `${when} · Android cut the microphone here: this stretch recorded silence`;
  if (b.dead) return `${when} · the recorder wrote pure digital silence here`;
  const phone = b.phoneMic ? " · on the phone mic, not the one chosen" : "";
  if (b.level == null) return `${when} · screen was off, so the level was not sampled (cuts still show red)${phone}`;
  return `${when} · sound captured, level ${Math.round(b.level * 100)}%${b.level < 0.15 ? " (quiet)" : ""}${phone}`;
}

const KEY = "Each bar is 30 s, newest on the right. Green: sound · dark: quiet · red: mic cut · amber: pure silence · grey: screen off · blue: phone mic instead of the chosen one. Tap a bar for details.";

/**
 * The take so far, as 30-second bars that always show the whole of it:
 * bars narrow as it grows rather than scrolling the start away, since "was
 * the first hour fine?" is the question two hours in. They grow from the
 * right, so the newest sits beside the live wave. A cut stretch is red at
 * full height whatever its level; a stretch with no samples is a low grey
 * bar, honest that it is unknown rather than quiet. No standing legend: a tap
 * on a bar says what it is, a tap elsewhere says what the colours mean. The
 * live wave polls on its own, so neither the screen nor this strip
 * re-renders at its pace.
 */
export default function ActivityStrip({ buckets }: { buckets: Bucket[] }) {
  const [width, setWidth] = useState(0);
  const [info, setInfo] = useState<string | null>(null);
  useEffect(() => {
    if (!info) return;
    const t = setTimeout(() => setInfo(null), 5000);
    return () => clearTimeout(t);
  }, [info]);

  const per = width ? Math.ceil(buckets.length / Math.floor(width / BAR_MIN)) : 1;
  const shown: Bucket[] = [];
  for (let i = 0; i < buckets.length; i += per) shown.push(per === 1 ? buckets[i] : merge(buckets.slice(i, i + per)));
  const barW = shown.length ? Math.max(BAR_MIN, Math.min(BAR_MAX, width / shown.length)) : BAR_MAX;
  const gap = barW >= 4 ? 1 : 0;

  // Bars are anchored right, so the empty part of the strip is on the left.
  const onStrip = (x: number) => {
    const offset = width - shown.length * barW;
    const i = Math.floor((x - offset) / barW);
    if (i < 0 || i >= shown.length) return setInfo(KEY);
    const fromS = i * per * BUCKET_S;
    setInfo(explain(shown[i], fromS, Math.min(buckets.length, (i + 1) * per) * BUCKET_S));
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <Pressable style={styles.strip} onLayout={(e) => setWidth(e.nativeEvent.layout.width)} onPress={(e) => onStrip(e.nativeEvent.locationX)}>
          {shown.map((b, i) => {
            const h = b.cut || b.dead ? 1 : b.level == null ? 0.12 : Math.max(0.06, b.level);
            return (
              <View
                key={i}
                style={{ width: Math.max(BAR_MIN, barW - gap), marginRight: gap, height: h * HEIGHT, backgroundColor: color(b), borderRadius: barW >= 4 ? 1 : 0 }}
              />
            );
          })}
        </Pressable>
      </View>
      {width && shown.length ? <Axis width={width} span={shown.length * barW} totalS={buckets.length * BUCKET_S} /> : null}
      {info ? <Text style={styles.info}>{info}</Text> : null}
    </View>
  );
}

const axisClock = (s: number) =>
  s < 3600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;

/**
 * Minimal time labels under the strip: where the take began, the middle
 * once there is room, and now. The bars sit at the right, so the labels
 * follow them rather than the strip's full width.
 */
function Axis({ width, span, totalS }: { width: number; span: number; totalS: number }) {
  const left = width - span;
  const LW = 36;
  const marks: { x: number; t: string; align: "left" | "center" | "right" }[] = [{ x: width - LW, t: "now", align: "right" }];
  if (span > 2 * LW + 4) marks.push({ x: left, t: "0", align: "left" });
  if (span > 140 && totalS >= 120) marks.push({ x: left + span / 2 - LW / 2, t: axisClock(totalS / 2), align: "center" });
  return (
    <View style={styles.axis}>
      {marks.map((m) => (
        <Text key={m.t + m.align} style={[styles.axisTxt, { left: Math.max(0, Math.min(width - LW, m.x)), width: LW, textAlign: m.align }]}>
          {m.t}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: "stretch", marginTop: 14 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  strip: { flex: 1, height: HEIGHT, flexDirection: "row", alignItems: "flex-end", justifyContent: "flex-end", overflow: "hidden" },
  wave: { height: WAVE_H, flexDirection: "row", alignItems: "center", overflow: "hidden" },
  waveInfo: { color: "#9aa0a6", fontSize: 11, marginTop: 4, lineHeight: 15 },
  axis: { height: 13, marginTop: 2, marginRight: 0 },
  axisTxt: { position: "absolute", top: 0, color: "#6b7280", fontSize: 10 },
  info: { color: "#9aa0a6", fontSize: 12, marginTop: 6, textAlign: "center", lineHeight: 17 },
});

const WAVE_MS = 5000;
const SLOT_MS = 100;
const SLOTS = WAVE_MS / SLOT_MS;

/** Peak loudness zones, in dBFS. This phone's speech peaks at about -17 to
 *  -3 dBFS close up (Settings probe), and the recorder distorts at 0. */
const ZONE = {
  silence: { below: -45, color: "#4b5563" },
  quiet: { below: -30, color: "#6ee7b7" },
  good: { below: -3, color: "#10b981" },
  loud: { color: "#fb923c" },
};
function zoneColor(db: number): string {
  if (db < ZONE.silence.below) return ZONE.silence.color;
  if (db < ZONE.quiet.below) return ZONE.quiet.color;
  if (db < ZONE.good.below) return ZONE.good.color;
  return ZONE.loud.color;
}

/** Bar height for a peak in dBFS. Curved, so room noise (about -45) stays a
 *  sliver and speech (-25 to -5) fills the box: a straight dB scale drew
 *  near-silence already a quarter high. */
function waveH(db: number): number {
  const x = Math.max(0, Math.min(1, (db + 50) / 50));
  return Math.pow(x, 1.8) * WAVE_H;
}

const WAVE_KEY =
  "Live, the last 5 s, newest on the right. Grey: silence · light green: quiet or far away · green: a good voice level · orange: very loud, may distort · red: Android has cut the mic.";

/**
 * The last five seconds as a scrolling wave, newest on the right, mirrored
 * round the middle like a recorder app's, older bars fading out. Colour is
 * the loudness zone of each 100 ms, from the raw peak, so it answers "is it
 * hearing me, and at a usable level?". Redrawn about 12 times a second,
 * which is why it is its own component: only this box re-renders. Draws
 * from reads the screen already makes; with the screen off nothing draws.
 */
export function LiveWave({ readNow }: { readNow: () => NowLevel }) {
  const [now, setNow] = useState<NowLevel>({ level: null, cut: false });
  const [w, setW] = useState(0);
  const [info, setInfo] = useState<string | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(readNow()), 80);
    return () => clearInterval(t);
  }, [readNow]);
  useEffect(() => {
    if (!info) return;
    const t = setTimeout(() => setInfo(null), 6000);
    return () => clearTimeout(t);
  }, [info]);

  const slots: (number | null)[] = new Array(SLOTS).fill(null);
  const at = now.at ?? 0;
  for (const r of now.recent ?? []) {
    const i = SLOTS - 1 - Math.floor((at - r.at) / SLOT_MS);
    if (i < 0 || i >= SLOTS) continue;
    slots[i] = Math.max(slots[i] ?? -160, r.db);
  }
  const barW = w ? w / SLOTS : 2;
  const gap = barW >= 3 ? 1 : 0;

  return (
    <View>
      <Pressable style={styles.wave} onLayout={(e) => setW(e.nativeEvent.layout.width)} onPress={() => setInfo(WAVE_KEY)}>
        {slots.map((db, i) => (
          <View
            key={i}
            style={{
              width: Math.max(1, barW - gap),
              marginRight: gap,
              height: db == null ? 2 : Math.max(2, waveH(db)),
              borderRadius: barW / 2,
              opacity: 0.3 + 0.7 * (i / (SLOTS - 1)),
              backgroundColor: now.cut ? COLOR.cut : db == null ? COLOR.unknown : zoneColor(db),
            }}
          />
        ))}
      </Pressable>
      {info ? <Text style={styles.waveInfo}>{info}</Text> : null}
    </View>
  );
}
