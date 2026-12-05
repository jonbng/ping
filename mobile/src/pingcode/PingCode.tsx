// Your Ping code, drawn around your blob: rings of sound-wave arcs that carry your friend code.
//
// It's alive, and stays readable the whole time (read.ts doesn't care about rotation or a few % of thickness):
// - arrival: the finder ring draws itself, then the arcs sweep on, ring by ring from the blob outward;
// - a ping every few seconds: a swell travels outward through the rings and the dot on top nods;
// - the whole code turns slowly, and a few faint motes drift around it (too faint to read as ink).
import { Canvas, Circle, Group, Path, Skia, type SkPath } from "@shopify/react-native-skia";
import { useEffect, useMemo } from "react";
import { StyleSheet } from "react-native";
import { useDerivedValue, useSharedValue, withDelay, withTiming, type SharedValue } from "react-native-reanimated";
import { useBlobClock } from "../blob/clock";
import { EASE } from "../space/ui";
import { encodeCode } from "./code";
import { arcRuns, BLOB_SIZE, codeInk, DOT, EXTENT, OUTER, polar, RINGS, STROKE, type Run } from "./geometry";

/** Seconds between pings, and how long one swell takes to cross the code. */
const PING_EVERY = 2.8;
const PING_CROSS = 1.1;
/** One turn every this many seconds. */
const TURN_S = 48;
/** The motes drift out to here (code units). */
const MARGIN = 150;
const MOTES = 14;
const ARRIVE_MS = 1500;

type Props = {
  /** Your friend code (WORD-WORD-NN). Nothing is drawn if it can't be encoded. */
  code: string;
  color: string;
  visible: boolean;
  /** Your blob's centre and size, px: the code is drawn around it. */
  x: number;
  y: number;
  blobSize: number;
};

const deg = (a: number) => (a * 180) / Math.PI - 90; // from-the-top-clockwise radians → Skia degrees

function arcPath(r: number, from: number, to: number): SkPath {
  return Skia.PathBuilder.Make()
    .addArc(Skia.XYWHRect(-r, -r, 2 * r, 2 * r), deg(from), ((to - from) * 180) / Math.PI)
    .detach();
}

/** 0..1..0 as the ping's swell passes radius r at time t (seconds). */
function swell(t: number, r: number): number {
  "worklet";
  const phase = (t % PING_EVERY) / PING_CROSS;
  const front = 40 + phase * (DOT.r + 20 - 40);
  const d = (front - r) / 10;
  return phase > 1.2 ? 0 : Math.exp(-d * d);
}

function Arc({ run, color, arrive, clock }: { run: Run; color: string; arrive: SharedValue<number>; clock: SharedValue<number> }) {
  const r = RINGS[run.ring].r;
  const path = useMemo(() => arcPath(r, run.from, run.to), [r, run.from, run.to]);
  // Sweep on: inner rings first, and round each ring from the top.
  const delay = 0.22 + run.ring * 0.14 + (run.from / (Math.PI * 2)) * 0.22;
  const end = useDerivedValue(() => Math.min(1, Math.max(0, (arrive.value - delay) / 0.3)));
  const width = useDerivedValue(() => STROKE * (1 + 0.16 * swell(clock.value, r)));
  return <Path path={path} style="stroke" strokeCap="round" strokeWidth={width} color={color} start={0} end={end} />;
}

const MOTE_SEEDS = Array.from({ length: MOTES }, (_, i) => {
  const h = Math.sin(i * 91.7) * 43758.5453;
  const f = h - Math.floor(h);
  return { a: (i / MOTES) * Math.PI * 2 + f, r: EXTENT + 8 + f * (MARGIN - EXTENT - 14), s: 0.05 + f * 0.08, size: 1.2 + f * 1.6 };
});

export function PingCode({ code, color, visible, x, y, blobSize }: Props) {
  const clock = useBlobClock();
  const arrive = useSharedValue(0);
  const shown = useSharedValue(0);
  useEffect(() => {
    if (visible) {
      arrive.set(0);
      arrive.set(withDelay(120, withTiming(1, { duration: ARRIVE_MS, easing: EASE })));
      shown.set(withTiming(1, { duration: 200 }));
    } else shown.set(withTiming(0, { duration: 260, easing: EASE }));
  }, [visible, arrive, shown]);

  const bits = useMemo(() => encodeCode(code), [code]);
  const runs = useMemo(() => (bits ? arcRuns(bits) : []), [bits]);
  const ink = codeInk(color);
  const k = blobSize / BLOB_SIZE;
  const side = MARGIN * 2 * k;

  const outer = useMemo(() => arcPath(OUTER.r, 0, Math.PI * 2), []);
  const outerEnd = useDerivedValue(() => Math.min(1, arrive.value / 0.35));
  const [dx, dy] = polar(DOT.r, 0);
  const dotR = useDerivedValue(() => DOT.size * Math.min(1, Math.max(0, (arrive.value - 0.3) / 0.15)) * (1 + 0.22 * swell(clock.value, DOT.r)));
  const spin = useDerivedValue(() => [{ translateX: side / 2 }, { translateY: side / 2 }, { scale: k }, { rotate: (clock.value / TURN_S) * Math.PI * 2 }]);
  const motes = useDerivedValue(() => {
    const b = Skia.PathBuilder.Make();
    const t = clock.value;
    for (const m of MOTE_SEEDS) {
      const a = m.a - t * m.s;
      const r = m.r + 5 * Math.sin(t * 0.6 + m.a * 3);
      b.addCircle(r * Math.sin(a), -r * Math.cos(a), m.size);
    }
    return b.detach();
  });
  const motesOpacity = useDerivedValue(() => 0.16 * arrive.value);
  const opacity = useDerivedValue(() => shown.value);

  if (!bits) return null;
  return (
    <Canvas pointerEvents="none" style={[styles.canvas, { left: x - side / 2, top: y - side / 2, width: side, height: side }]}>
      <Group opacity={opacity} transform={spin}>
        <Path path={motes} color={ink} opacity={motesOpacity} />
        <Path path={outer} style="stroke" strokeWidth={OUTER.w} color={ink} start={0} end={outerEnd} />
        <Circle cx={dx} cy={dy} r={dotR} color={ink} />
        {runs.map((run) => (
          <Arc key={`${run.ring}-${run.from}`} run={run} color={ink} arrive={arrive} clock={clock} />
        ))}
      </Group>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  canvas: { position: "absolute", zIndex: 4 },
});
