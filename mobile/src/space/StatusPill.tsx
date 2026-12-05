// The small white pill near the top ("{name} hears you", "sent to {name}", "your code is …").
//
// API (store-driven, callable from anywhere, including outside React):
//   showStatus(text, ms?)  shows `text`; hides itself after `ms` (default 1600). Pass `ms = 0` to keep
//                          it up until hideStatus() or the next showStatus().
//   hideStatus()           fades it out.
// Only one message shows at a time; a new showStatus() replaces the current one and restarts its timer.
import { useEffect } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { create } from "zustand";

type StatusState = { text: string; visible: boolean };
const useStatus = create<StatusState>(() => ({ text: "", visible: false }));

let timer: ReturnType<typeof setTimeout> | null = null;

export function showStatus(text: string, ms = 1600): void {
  if (timer) clearTimeout(timer);
  timer = null;
  useStatus.setState({ text, visible: true });
  if (ms > 0) timer = setTimeout(hideStatus, ms);
}

export function hideStatus(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  useStatus.setState({ visible: false });
}

const EASE = Easing.bezier(0.22, 1, 0.36, 1);

export function StatusPill({ top }: { top: number }) {
  // hideStatus() keeps `text`, so the pill fades out with its last message.
  const { text, visible } = useStatus();

  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, { duration: visible ? 350 : 300, easing: EASE });
  }, [visible, on]);
  const style = useAnimatedStyle(() => ({
    opacity: on.value,
    transform: [{ translateY: (1 - on.value) * -6 }],
  }));

  return (
    <Animated.View pointerEvents="none" style={[styles.wrap, { top }, style]}>
      <View style={styles.pill}>
        <Text style={styles.text} numberOfLines={1}>
          {text}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 30 },
  pill: {
    maxWidth: 240,
    paddingVertical: 8,
    paddingHorizontal: 15,
    borderRadius: 99,
    backgroundColor: "#ffffff",
    boxShadow: "0 1px 2px rgba(0,0,0,0.06), 0 6px 20px -8px rgba(0,0,0,0.18)",
  },
  text: { color: "#1d1e22", fontSize: 13 },
});
