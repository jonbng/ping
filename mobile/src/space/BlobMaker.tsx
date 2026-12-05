// State 2 (spec §5.2), also "edit my blob": your name, then color / hair / hair color / eyes / shape
// pickers and "that's me". The blob itself is the `me` blob in Space, redrawn from the draft on every pick.
import { Canvas, Circle, Group, Path, Skia } from "@shopify/react-native-skia";
import { memo, useEffect, useMemo, useRef } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Eye, Hair } from "../blob/Blob";
import { COLORS, EYES, HAIRCUTS, HAIR_COLORS, SHAPES, type Avatar, type EyeId, type HaircutId, type ShapeId } from "../blob/catalog";
import { eyeParts, hairParts, shapePath } from "../blob/geometry";
import { cleanName, NAME_MAX } from "./forms";
import { Button, Tap } from "./controls";
import { Reveal } from "./Reveal";
import { INK, LINE, MUTED, SOFT, SOFT_ON, type } from "./ui";

const CHIP = 38;
const ART = 28;
const SWATCH = 24;
const SHAPE_IDS = Object.keys(SHAPES) as ShapeId[];
/** The haircut chips' head, the same grey as the pre-onboarding placeholder blob. */
const HEAD_FILL = "#c9c8c3";

type Props = {
  visible: boolean;
  top: number;
  /** How far the panel stays above the screen bottom (the safe area). */
  bottom: number;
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

/** The chips' clip mask: the grey head's outline, so caps hug it like they hug the blob. */
const HEAD_PATH = Skia.Path.MakeFromSVGString("M10 52a40 40 0 1 0 80 0a40 40 0 1 0-80 0Z")!;

const HairArt = memo(function HairArt({ hair }: { hair: HaircutId }) {
  const parts = useMemo(() => hairParts(hair, INK), [hair]);
  return (
    <Canvas style={styles.art}>
      <Group transform={[{ scale: ART / 100 }]}>
        {parts.back.map((part, i) => (
          <Hair key={`b${i}`} part={part} />
        ))}
        <Circle cx={50} cy={52} r={40} color={HEAD_FILL} />
        <Group clip={HEAD_PATH}>
          {parts.cap.map((part, i) => (
            <Hair key={`c${i}`} part={part} />
          ))}
        </Group>
        {parts.front.map((part, i) => (
          <Hair key={`f${i}`} part={part} />
        ))}
      </Group>
    </Canvas>
  );
});

function Chip({ on, label, onPress, children }: { on: boolean; label: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Tap
      onPress={onPress}
      pressScale={0.9}
      style={[styles.chip, on && styles.chipOn]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
    >
      {children}
    </Tap>
  );
}

export function BlobMaker({ visible, top, bottom, name, avatar, busy, onName, onPick, onDone }: Props) {
  const valid = cleanName(name) !== null;
  const scroll = useRef<ScrollView>(null);
  useEffect(() => {
    if (visible) scroll.current?.scrollTo({ y: 0, animated: false });
  }, [visible]);

  return (
    <Reveal visible={visible} style={[styles.wrap, { top, bottom }]}>
      {/* Hair, eyes, and shape run past the screen. The panel is the space under the blob, and it scrolls. */}
      <ScrollView
        ref={scroll}
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        <TextInput
          style={styles.name}
          value={name}
          onChangeText={onName}
          maxLength={NAME_MAX}
          placeholder="your name"
          placeholderTextColor={MUTED}
          selectionColor={INK}
          cursorColor={INK}
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="done"
          editable={visible && !busy}
          accessibilityLabel="your name"
        />

        <View style={styles.editor}>
          <Text style={[type.label, styles.lbl]}>color</Text>
          <View style={styles.row}>
            {COLORS.map((c) => (
              <Tap
                key={c}
                onPress={() => onPick({ color: c })}
                pressScale={0.85}
                hitSlop={4}
                style={[styles.ring, avatar.color === c && styles.ringOn]}
                accessibilityRole="button"
                accessibilityLabel={`color ${c}`}
                accessibilityState={{ selected: avatar.color === c }}
              >
                <View style={[styles.sw, { backgroundColor: c }]} />
              </Tap>
            ))}
          </View>

          <Text style={[type.label, styles.lbl]}>hair</Text>
          <View style={styles.row}>
            {HAIRCUTS.map((h) => (
              <Chip key={h} on={avatar.hair === h} label={`${h} haircut`} onPress={() => onPick({ hair: h })}>
                <HairArt hair={h} />
              </Chip>
            ))}
          </View>

          <Text style={[type.label, styles.lbl]}>hair color</Text>
          <View style={styles.row}>
            {HAIR_COLORS.map((c) => (
              <Tap
                key={c}
                onPress={() => onPick({ hairColor: c })}
                pressScale={0.85}
                hitSlop={4}
                style={[styles.ring, avatar.hairColor === c && styles.ringOn]}
                accessibilityRole="button"
                accessibilityLabel={`hair color ${c}`}
                accessibilityState={{ selected: avatar.hairColor === c }}
              >
                <View style={[styles.sw, { backgroundColor: c }]} />
              </Tap>
            ))}
          </View>

          <Text style={[type.label, styles.lbl]}>eyes</Text>
          <View style={styles.row}>
            {EYES.map((e) => (
              <Chip key={e} on={avatar.eyes === e} label={`${e} eyes`} onPress={() => onPick({ eyes: e })}>
                <EyeArt eyes={e} />
              </Chip>
            ))}
          </View>

          <Text style={[type.label, styles.lbl]}>shape</Text>
          <View style={styles.row}>
            {SHAPE_IDS.map((s) => (
              <Chip key={s} on={avatar.shape === s} label={`${s} shape`} onPress={() => onPick({ shape: s })}>
                <ShapeArt shape={s} />
              </Chip>
            ))}
          </View>

          <View style={styles.done}>
            <Button label={busy ? "one moment…" : "that's me"} onPress={onDone} disabled={!valid} busy={busy} />
          </View>
        </View>
      </ScrollView>
    </Reveal>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, zIndex: 25 },
  scroll: { flex: 1 },
  scrollContent: { paddingBottom: 24 },
  name: {
    alignSelf: "center",
    minWidth: 140,
    paddingVertical: 4,
    paddingHorizontal: 10,
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.2,
    color: INK,
    textAlign: "center",
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    borderBottomColor: LINE,
  },
  editor: { paddingHorizontal: 16, marginTop: 4, alignItems: "center" },
  lbl: { alignSelf: "stretch", textAlign: "center", marginTop: 14, marginBottom: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  // A 2 px background gap, then a 2 px ink ring (the ring is always there, transparent until picked).
  ring: { padding: 2, borderRadius: 99, borderWidth: 2, borderColor: "transparent" },
  ringOn: { borderColor: INK },
  sw: { width: SWATCH, height: SWATCH, borderRadius: SWATCH / 2 },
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
  chipOn: { backgroundColor: SOFT_ON, borderColor: INK },
  art: { width: ART, height: ART },
  done: { flexDirection: "row", justifyContent: "center", marginTop: 22 },
});
