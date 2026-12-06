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
export type NowLevel = { level: number | null; cut: boolean };

const BAR_MAX = 8; // dp per bucket until the strip is full
const BAR_MIN = 1; // narrowest bar that still draws; past it, buckets merge for display
const HEIGHT = 36;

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
 * right, so the newest sits beside the level-now bar. A cut stretch is red at
 * full height whatever its level; a stretch with no samples is a low grey
 * bar, honest that it is unknown rather than quiet. No standing legend: a tap
 * on a bar says what it is, a tap elsewhere says what the colours mean. The
 * level now is polled by this component alone, so the screen does not
 * re-render four times a second.
 */
export default function ActivityStrip({ buckets, readNow }: { buckets: Bucket[]; readNow: () => NowLevel }) {
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState<NowLevel>({ level: null, cut: false });
  const [info, setInfo] = useState<string | null>(null);
  useEffect(() => {
    if (!info) return;
    const t = setTimeout(() => setInfo(null), 5000);
    return () => clearTimeout(t);
  }, [info]);

  useEffect(() => {
    const t = setInterval(() => setNow(readNow()), 250);
    return () => clearInterval(t);
  }, [readNow]);

  const per = width ? Math.ceil(buckets.length / Math.floor(width / BAR_MIN)) : 1;
  const shown: Bucket[] = [];
  for (let i = 0; i < buckets.length; i += per) shown.push(per === 1 ? buckets[i] : merge(buckets.slice(i, i + per)));
  const barW = shown.length ? Math.max(BAR_MIN, Math.min(BAR_MAX, width / shown.length)) : BAR_MAX;
  const gap = barW >= 4 ? 1 : 0;

  const nowH = now.cut ? 1 : now.level ?? 0;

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
        <Pressable
          style={styles.nowBox}
          onPress={() => setInfo(now.cut ? "Now: Android has cut the microphone" : now.level == null ? "Now: no level (paused, between segments, or screen just turned on)" : `Now: level ${Math.round(now.level * 100)}%`)}
        >
          <View style={{ height: Math.max(2, nowH * HEIGHT), width: 10, borderRadius: 2, backgroundColor: now.cut ? COLOR.cut : now.level == null ? COLOR.unknown : nowH < 0.15 ? COLOR.quiet : COLOR.ok }} />
        </Pressable>
      </View>
      {info ? <Text style={styles.info}>{info}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: "stretch", marginTop: 14 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  strip: { flex: 1, height: HEIGHT, flexDirection: "row", alignItems: "flex-end", justifyContent: "flex-end", overflow: "hidden" },
  nowBox: { width: 18, height: HEIGHT, alignItems: "center", justifyContent: "flex-end", marginLeft: 6 },
  info: { color: "#9aa0a6", fontSize: 12, marginTop: 6, textAlign: "center", lineHeight: 17 },
});
