// "You" state: your code (tap to share), "edit my blob" / "edit my sound" / "add a friend", and the playback-safety settings
// as quiet rows (out loud · loudness · home).
import { useEffect, useState } from "react";
import { Share, StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { TranslationSettings } from "../translation/TranslationSettings";
import { Button, Tap } from "./controls";
import { EASE, FAINT, INK, LINE, MUTED, SOFT, type } from "./ui";

type Props = {
  visible: boolean;
  code: string;
  top: number;
  onEdit: () => void;
  onEditSound: () => void;
  onAdd: () => void;
  /** Playback safety (spec §6.6–§6.8): the override in force, e.g. "loud OK · 42 min"; tap cycles it. */
  overrideText: string;
  onOverride: () => void;
  onSetHome: () => void;
};

/** One block of the card: rises in a beat after the one above it, all leave together. */
function Rise({ visible, i, children, style }: { visible: boolean; i: number; children: React.ReactNode; style?: object }) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = visible
      ? withDelay(i * 60, withTiming(1, { duration: 550, easing: EASE }))
      : withTiming(0, { duration: 350, easing: EASE });
  }, [visible, on, i]);
  const a = useAnimatedStyle(() => ({ opacity: on.value, transform: [{ translateY: (1 - on.value) * 10 }] }));
  return <Animated.View style={[style, a]}>{children}</Animated.View>;
}

function Row({ label, value, onPress, hint, last }: { label: string; value: string; onPress: () => void; hint: string; last?: boolean }) {
  return (
    <Tap
      onPress={onPress}
      pressScale={0.98}
      style={[styles.rowItem, !last && styles.rowLine]}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      accessibilityHint={hint}
    >
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValue} numberOfLines={1}>
        {value}
      </Text>
      <Text style={styles.chev}>›</Text>
    </Tap>
  );
}

const LOUDNESS: Walkie.Loudness[] = ["quiet", "normal", "loud", "max"];

/** The loudness setting for the phone speaker: tap cycles quiet → normal → loud → max and plays a sample. */
function useLoudness(): [Walkie.Loudness, () => void] {
  const [level, setLevel] = useState<Walkie.Loudness>("loud");
  useEffect(() => {
    Walkie.getLoudness().then(setLevel).catch(() => {});
  }, []);
  const next = () => {
    const to = LOUDNESS[(LOUDNESS.indexOf(level) + 1) % LOUDNESS.length];
    setLevel(to);
    Walkie.setLoudness(to)
      .then(() => Walkie.playSampleSound())
      .catch(() => setLevel(level));
  };
  return [level, next];
}

export function MeCard({ visible, code, top, onEdit, onEditSound, onAdd, overrideText, onOverride, onSetHome }: Props) {
  const [loudness, nextLoudness] = useLoudness();
  const share = () => {
    Share.share({ message: code }).catch(() => {});
  };

  return (
    <View pointerEvents={visible ? "box-none" : "none"} style={[styles.card, { top }]}>
      <Rise visible={visible} i={0} style={styles.center}>
        <Text style={type.label}>your code</Text>
        <Tap onPress={share} pressScale={0.96} style={styles.code} accessibilityRole="button" accessibilityLabel={`your code, ${code}`} accessibilityHint="share your code">
          <Text style={styles.codeText} selectable={false}>
            {code}
          </Text>
        </Tap>
        <Text style={type.small}>friends add you with this · tap to share</Text>
      </Rise>

      <Rise visible={visible} i={1} style={styles.buttons}>
        <Button label="edit my blob" light onPress={onEdit} />
        <Button label="edit my sound" light onPress={onEditSound} />
        <Button label="add a friend" onPress={onAdd} />
      </Rise>

      <Rise visible={visible} i={2} style={styles.list}>
        <Row label="out loud" value={overrideText} onPress={onOverride} hint="changes when ping may play out loud" />
        <Row label="loudness" value={loudness} onPress={nextLoudness} hint="changes how loud messages play on the speaker" />
        <Row label="home" value="set it here" onPress={onSetHome} hint="saves where you are now as home" last />
      </Rise>
      <Rise visible={visible} i={3}><TranslationSettings /></Rise>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  center: { alignItems: "center" },
  code: { marginTop: 8, marginBottom: 8, paddingVertical: 10, paddingHorizontal: 22, borderRadius: 99, backgroundColor: SOFT },
  codeText: { fontSize: 20, fontWeight: "600", letterSpacing: 2.5, color: INK, fontVariant: ["tabular-nums"] },
  buttons: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 20, paddingHorizontal: 16 },
  list: { marginTop: 18, width: 264, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: LINE },
  rowItem: { flexDirection: "row", alignItems: "center", height: 46, paddingHorizontal: 16 },
  rowLine: { borderBottomWidth: StyleSheet.hairlineWidth * 2, borderBottomColor: LINE },
  rowLabel: { fontSize: 14, color: INK, flex: 1 },
  rowValue: { fontSize: 13.5, color: MUTED, maxWidth: 140 },
  chev: { fontSize: 18, color: FAINT, marginLeft: 8, marginTop: -2 },
});
