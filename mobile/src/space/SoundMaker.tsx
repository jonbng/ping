// "make your sound" (sound IDs spec §5.1), after making your blob; also "edit my sound" from You. Three rows:
// voice, motif, pitch. Every pick plays the sound and your blob (the `me` blob in Space) wobbles with it.
import { Canvas, Circle, Path, Skia } from "@shopify/react-native-skia";
import { memo, useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { MOTIFS, MOTIF_STEPS, PITCHES, VOICE_LABELS, VOICES, type MotifId, type Sound } from "../sound/catalog";
import { Button, Tap } from "./controls";
import { Reveal } from "./Reveal";
import { INK, LINE, SOFT, SOFT_ON, type } from "./ui";

const CHIP = 38;
const ART = 28;

type Props = {
  visible: boolean;
  top: number;
  sound: Sound;
  busy: boolean;
  onPick: (patch: Partial<Omit<Sound, "v">>) => void;
  onDone: () => void;
};

/** A motif's notes as dots, higher notes higher, joined by a hairline: its little contour. */
const MotifArt = memo(function MotifArt({ motif }: { motif: MotifId }) {
  const steps = MOTIF_STEPS[motif];
  const pts = useMemo(() => {
    const n = steps.length;
    return steps.map((s, i) => ({ x: 5 + (n === 1 ? 9 : (i * 18) / (n - 1)), y: 23 - s * 4.5 }));
  }, [steps]);
  const line = useMemo(
    () => Skia.Path.MakeFromSVGString(pts.map((q, i) => `${i === 0 ? "M" : "L"}${q.x} ${q.y}`).join(" "))!,
    [pts],
  );
  return (
    <Canvas style={styles.art}>
      <Path path={line} color={LINE} style="stroke" strokeWidth={1.5} />
      {pts.map((q, i) => (
        <Circle key={i} cx={q.x} cy={q.y} r={2.6} color={INK} />
      ))}
    </Canvas>
  );
});

function Pill({ on, label, a11y, onPress }: { on: boolean; label: string; a11y: string; onPress: () => void }) {
  return (
    <Tap
      onPress={onPress}
      pressScale={0.92}
      style={[styles.pill, on && styles.on]}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ selected: on }}
    >
      <Text style={styles.pillText}>{label}</Text>
    </Tap>
  );
}

export function SoundMaker({ visible, top, sound, busy, onPick, onDone }: Props) {
  return (
    <Reveal visible={visible} style={[styles.wrap, { top }]}>
      <Text style={[type.title, styles.center]}>make your sound</Text>
      <Text style={[type.sub, styles.center, styles.sub]}>friends hear this when you can&apos;t be heard</Text>

      <View style={styles.editor}>
        <Text style={[type.label, styles.lbl]}>voice</Text>
        <View style={styles.row}>
          {VOICES.map((v) => (
            <Pill key={v} on={sound.voice === v} label={VOICE_LABELS[v]} a11y={`${v} voice`} onPress={() => onPick({ voice: v })} />
          ))}
        </View>

        <Text style={[type.label, styles.lbl]}>tune</Text>
        <View style={styles.row}>
          {MOTIFS.map((m) => (
            <Tap
              key={m}
              onPress={() => onPick({ motif: m })}
              pressScale={0.9}
              style={[styles.chip, sound.motif === m && styles.on]}
              accessibilityRole="button"
              accessibilityLabel={`${m} tune`}
              accessibilityState={{ selected: sound.motif === m }}
            >
              <MotifArt motif={m} />
            </Tap>
          ))}
        </View>

        <Text style={[type.label, styles.lbl]}>pitch</Text>
        <View style={styles.row}>
          {PITCHES.map((p) => (
            <Pill key={p} on={sound.pitch === p} label={p} a11y={`${p} pitch`} onPress={() => onPick({ pitch: p })} />
          ))}
        </View>

        <View style={styles.done}>
          <Button label={busy ? "one moment…" : "that's me"} onPress={onDone} busy={busy} />
        </View>
      </View>
    </Reveal>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, zIndex: 25 },
  center: { textAlign: "center", alignSelf: "center", paddingHorizontal: 24 },
  sub: { marginTop: 4 },
  editor: { paddingHorizontal: 16, marginTop: 4, alignItems: "center" },
  lbl: { alignSelf: "stretch", textAlign: "center", marginTop: 14, marginBottom: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  chip: {
    width: CHIP,
    height: CHIP,
    borderRadius: 13,
    backgroundColor: SOFT,
    borderWidth: 1.5,
    borderColor: "transparent",
    alignItems: "center",
    justifyContent: "center",
  },
  pill: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: 17,
    backgroundColor: SOFT,
    borderWidth: 1.5,
    borderColor: "transparent",
    alignItems: "center",
    justifyContent: "center",
  },
  pillText: { fontSize: 14, color: INK },
  on: { backgroundColor: SOFT_ON, borderColor: INK },
  art: { width: ART, height: ART },
  done: { flexDirection: "row", justifyContent: "center", marginTop: 22 },
});
