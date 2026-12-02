// "You" state: your code (tap to share), plus "edit my blob" / "add a friend".
import { useEffect } from "react";
import { Pressable, Share, StyleSheet, Text, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

const EASE = Easing.bezier(0.22, 1, 0.36, 1);

type Props = {
  visible: boolean;
  code: string;
  top: number;
  onEdit: () => void;
  onAdd: () => void;
  /** Playback safety (spec §6.6–§6.8): the override in force, e.g. "loud OK · 42 min"; tap cycles it. */
  overrideText: string;
  onOverride: () => void;
  onSetHome: () => void;
};

export function MeCard({ visible, code, top, onEdit, onAdd, overrideText, onOverride, onSetHome }: Props) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, { duration: visible ? 550 : 450, easing: EASE });
  }, [visible, on]);
  const style = useAnimatedStyle(() => ({
    opacity: on.value,
    transform: [{ translateY: (1 - on.value) * 10 }],
  }));

  const share = () => {
    Share.share({ message: code }).catch(() => {});
  };

  return (
    <Animated.View pointerEvents={visible ? "box-none" : "none"} style={[styles.card, { top }, style]}>
      <Text style={styles.small}>your code</Text>
      <Pressable onPress={share} style={styles.code} accessibilityRole="button" accessibilityHint="share your code">
        <Text style={styles.codeText}>{code}</Text>
      </Pressable>
      <Text style={styles.hint}>friends add you with this</Text>
      <View style={styles.buttons}>
        <Pressable onPress={onEdit} style={[styles.button, styles.light]}>
          <Text style={[styles.buttonText, styles.lightText]}>edit my blob</Text>
        </Pressable>
        <Pressable onPress={onAdd} style={styles.button}>
          <Text style={styles.buttonText}>add a friend</Text>
        </Pressable>
      </View>
      <View style={styles.safety}>
        <Pressable onPress={onOverride} style={styles.chip} accessibilityRole="button"
          accessibilityLabel={`playing out loud: ${overrideText}`} accessibilityHint="changes when talkie may play out loud">
          <Text style={styles.chipText}>out loud: {overrideText}</Text>
        </Pressable>
        <Pressable onPress={onSetHome} style={styles.chip} accessibilityRole="button">
          <Text style={styles.chipText}>set this as home</Text>
        </Pressable>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  small: { fontSize: 12, color: "#8d8e93" },
  code: { marginTop: 6, paddingVertical: 10, paddingHorizontal: 18, borderRadius: 99, backgroundColor: "#ebeae6" },
  codeText: { fontSize: 17, fontWeight: "600", letterSpacing: 2, color: "#1d1e22" },
  hint: { fontSize: 12.5, color: "#8d8e93", marginTop: 10 },
  buttons: { flexDirection: "row", gap: 8, marginTop: 18 },
  button: { height: 44, paddingHorizontal: 22, borderRadius: 99, backgroundColor: "#1d1e22", justifyContent: "center" },
  buttonText: { color: "#ffffff", fontSize: 15 },
  light: { backgroundColor: "#ebeae6" },
  lightText: { color: "#1d1e22" },
  safety: { flexDirection: "row", gap: 8, marginTop: 14 },
  chip: { height: 34, paddingHorizontal: 14, borderRadius: 99, borderWidth: 1, borderColor: "#dcdbd6", justifyContent: "center" },
  chipText: { fontSize: 13, color: "#5c5d62" },
});
