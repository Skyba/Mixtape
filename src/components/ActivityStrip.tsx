import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

/**
 * One 30-second stretch of the take.
 *  level  0 (silent) .. 1 (loud), or null when nothing was sampled: the screen
 *         was off, and React Native does not run timers in the background.
 *  cut    Android cut the microphone at some point in it (isClientSilenced).
 *  dead   every sample was digital zero: the recorder is writing pure silence,
 *         which a real room never produces.
 */
export type Bucket = { level: number | null; cut: boolean; dead: boolean };
export type NowLevel = { level: number | null; cut: boolean };

const BAR_MAX = 8; // dp per bucket until the strip is full
const BAR_MIN = 1; // narrowest bar that still draws; past it, buckets merge for display
const HEIGHT = 36;

const COLOR = { ok: "#10b981", quiet: "#4b5563", unknown: "#374151", cut: "#ef4444", dead: "#f59e0b" };

/** Several buckets shown as one bar, once even 1 dp bars would not fit. */
function merge(bs: Bucket[]): Bucket {
  const lv = bs.map((b) => b.level).filter((l): l is number => l != null);
  return {
    level: lv.length ? lv.reduce((a, b) => a + b, 0) / lv.length : null,
    cut: bs.some((b) => b.cut),
    dead: bs.some((b) => b.dead),
  };
}

function color(b: Bucket): string {
  if (b.cut) return COLOR.cut;
  if (b.dead) return COLOR.dead;
  if (b.level == null) return COLOR.unknown;
  return b.level < 0.15 ? COLOR.quiet : COLOR.ok;
}

/**
 * The take so far, as 30-second bars that always show the whole of it:
 * bars narrow as it grows rather than scrolling the start away, since "was
 * the first hour fine?" is the question two hours in. A cut stretch is red
 * at full height whatever its level; a stretch with no samples is a low
 * grey bar, honest that it is unknown rather than quiet. Beside it, the level
 * right now, polled by this component alone so the screen does not re-render
 * four times a second.
 */
export default function ActivityStrip({ buckets, readNow }: { buckets: Bucket[]; readNow: () => NowLevel }) {
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState<NowLevel>({ level: null, cut: false });

  useEffect(() => {
    const t = setInterval(() => setNow(readNow()), 250);
    return () => clearInterval(t);
  }, [readNow]);

  const per = width ? Math.ceil(buckets.length / Math.floor(width / BAR_MIN)) : 1;
  const shown: Bucket[] = [];
  for (let i = 0; i < buckets.length; i += per) shown.push(per === 1 ? buckets[i] : merge(buckets.slice(i, i + per)));
  const barW = shown.length ? Math.max(BAR_MIN, Math.min(BAR_MAX, width / shown.length)) : BAR_MAX;
  const gap = barW >= 4 ? 1 : 0;

  const cutCount = buckets.filter((b) => b.cut || b.dead).length;
  const unknown = buckets.filter((b) => b.level == null && !b.cut && !b.dead).length;
  const nowH = now.cut ? 1 : now.level ?? 0;

  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <View style={styles.strip} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {shown.map((b, i) => {
            const h = b.cut || b.dead ? 1 : b.level == null ? 0.12 : Math.max(0.06, b.level);
            return (
              <View
                key={i}
                style={{ width: Math.max(BAR_MIN, barW - gap), marginRight: gap, height: h * HEIGHT, backgroundColor: color(b), borderRadius: barW >= 4 ? 1 : 0 }}
              />
            );
          })}
        </View>
        <View style={styles.nowBox}>
          <View style={{ height: Math.max(2, nowH * HEIGHT), width: 10, borderRadius: 2, backgroundColor: now.cut ? COLOR.cut : now.level == null ? COLOR.unknown : nowH < 0.15 ? COLOR.quiet : COLOR.ok }} />
        </View>
      </View>
      <Text style={[styles.legend, cutCount ? styles.legendBad : null]}>
        {cutCount
          ? `${cutCount * 30 >= 60 ? `${Math.round((cutCount * 30) / 60)} min` : `${cutCount * 30} s`} with the mic cut or silent (red/amber)`
          : now.level == null && !now.cut
            ? "level shows while the screen is on"
            : "each bar is 30 s · grey = screen was off"}
        {cutCount && unknown ? " · grey = screen was off" : ""}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignSelf: "stretch", marginTop: 14 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  strip: { flex: 1, height: HEIGHT, flexDirection: "row", alignItems: "flex-end", overflow: "hidden" },
  nowBox: { width: 18, height: HEIGHT, alignItems: "center", justifyContent: "flex-end", marginLeft: 6 },
  legend: { color: "#6b7280", fontSize: 11, marginTop: 4, textAlign: "center" },
  legendBad: { color: "#f87171" },
});
