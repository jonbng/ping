// State 2 (spec §5.2), also "edit my blob": your name, then color / eyes / shape pickers and
// "that's me". The blob itself is the `me` blob in Space, redrawn from the draft on every pick.
import { Canvas, Group, Path, Skia } from "@shopify/react-native-skia";
import { memo, useMemo } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Eye } from "../blob/Blob";
import { COLORS, EYES, SHAPES, type Avatar, type EyeId, type ShapeId } from "../blob/catalog";
import { eyeParts, shapePath } from "../blob/geometry";
import { cleanName, NAME_MAX } from "./forms";
import { Reveal } from "./Reveal";
import { INK, MUTED, SOFT, ui } from "./ui";

const CHIP = 36;
const ART = 28;
const SHAPE_IDS = Object.keys(SHAPES) as ShapeId[];

type Props = {
  visible: boolean;
  top: number;
  name: string;
  avatar: Avatar;
  busy: boolean;
  onName: (text: string) => void;
  onPick: (patch: Partial<Avatar>) => void;
  onDone: () => void;
};

// Eye chips: the prototype's viewBox "28 32 44 30", fitted (meet) into 28 × 28.
const EYE_VB = { x: 28, y: 32, w: 44, h: 30 };
const EYE_K = Math.min(ART / EYE_VB.w, ART / EYE_VB.h);
const EYE_TRANSFORM = [
  { translateX: (ART - EYE_VB.w * EYE_K) / 2 },
  { translateY: (ART - EYE_VB.h * EYE_K) / 2 },
  { scale: EYE_K },
  { translateX: -EYE_VB.x },
  { translateY: -EYE_VB.y },
];

const EyeArt = memo(function EyeArt({ eyes }: { eyes: EyeId }) {
  const parts = useMemo(() => eyeParts(eyes, INK), [eyes]);
  return (
    <Canvas style={styles.art}>
      <Group transform={EYE_TRANSFORM}>
        {parts.map((p, i) => (
          <Eye key={i} part={p} />
        ))}
      </Group>
    </Canvas>
  );
});

const ShapeArt = memo(function ShapeArt({ shape }: { shape: ShapeId }) {
  const path = useMemo(() => Skia.Path.MakeFromSVGString(shapePath(SHAPES[shape]))!, [shape]);
  return (
    <Canvas style={styles.art}>
      <Group transform={[{ scale: ART / 100 }]}>
        <Path path={path} color={INK} />
      </Group>
    </Canvas>
  );
});

function Chip({ on, label, onPress, children }: { on: boolean; label: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.chip, on && styles.chipOn]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
    >
      {children}
    </Pressable>
  );
}

export function BlobMaker({ visible, top, name, avatar, busy, onName, onPick, onDone }: Props) {
  const valid = cleanName(name) !== null;
  const disabled = !valid || busy;

  return (
    <Reveal visible={visible} style={[styles.wrap, { top }]}>
      <TextInput
        style={styles.name}
        value={name}
        onChangeText={onName}
        maxLength={NAME_MAX}
        placeholder="your name"
        placeholderTextColor={MUTED}
        autoCapitalize="words"
        autoCorrect={false}
        returnKeyType="done"
        editable={visible && !busy}
        accessibilityLabel="your name"
      />

      <View style={styles.editor}>
        <Text style={styles.lbl}>color</Text>
        <View style={styles.row}>
          {COLORS.map((c) => (
            <Pressable
              key={c}
              onPress={() => onPick({ color: c })}
              hitSlop={4}
              style={[styles.sw, { backgroundColor: c }, avatar.color === c && styles.swOn]}
              accessibilityRole="button"
              accessibilityLabel={`color ${c}`}
              accessibilityState={{ selected: avatar.color === c }}
            />
          ))}
        </View>

        <Text style={styles.lbl}>eyes</Text>
        <View style={styles.row}>
          {EYES.map((e) => (
            <Chip key={e} on={avatar.eyes === e} label={`${e} eyes`} onPress={() => onPick({ eyes: e })}>
              <EyeArt eyes={e} />
            </Chip>
          ))}
        </View>

        <Text style={styles.lbl}>shape</Text>
        <View style={styles.row}>
          {SHAPE_IDS.map((s) => (
            <Chip key={s} on={avatar.shape === s} label={`${s} shape`} onPress={() => onPick({ shape: s })}>
              <ShapeArt shape={s} />
            </Chip>
          ))}
        </View>

        <View style={styles.done}>
          <Pressable
            onPress={onDone}
            disabled={disabled}
            style={[ui.go, ui.wide, disabled && ui.disabled]}
            accessibilityRole="button"
            accessibilityState={{ disabled, busy }}
          >
            <Text style={ui.goText}>that&apos;s me</Text>
          </Pressable>
        </View>
      </View>
    </Reveal>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, zIndex: 25 },
  name: {
    alignSelf: "center",
    minWidth: 120,
    paddingVertical: 2,
    paddingHorizontal: 8,
    fontSize: 15,
    fontWeight: "600",
    color: INK,
    textAlign: "center",
  },
  editor: { paddingHorizontal: 22, marginTop: 6 },
  lbl: { fontSize: 11, color: "#9a9b9f", letterSpacing: 0.3, marginTop: 12, marginBottom: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  sw: { width: 22, height: 22, borderRadius: 11 },
  // Prototype: a 2 px background gap, then a 2 px ink ring.
  swOn: { outlineWidth: 2, outlineOffset: 2, outlineColor: INK, outlineStyle: "solid" },
  chip: {
    width: CHIP,
    height: CHIP,
    borderRadius: 12,
    backgroundColor: SOFT,
    borderWidth: 1.5,
    borderColor: "transparent",
    alignItems: "center",
    justifyContent: "center",
  },
  chipOn: { backgroundColor: "#dcdbd6", borderColor: INK },
  art: { width: ART, height: ART },
  done: { flexDirection: "row", justifyContent: "center", marginTop: 18 },
});
