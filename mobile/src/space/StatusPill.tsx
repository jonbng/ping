// The small white pill near the top ("{name} hears you", "sent to {name}", "your code is …").
//
// API (store-driven, callable from anywhere, including outside React):
//   showStatus(text, ms?, onPress?)  shows `text`; hides itself after `ms` (default 1600). Pass `ms = 0`
//                          to keep it up until hideStatus() or the next showStatus(). With `onPress` the
//                          pill is tappable (e.g. the battery-exemption offer); otherwise touches pass through.
//   hideStatus()           fades it out.
//   hideStatusIf(id)       fades it out only if it still shows the message showStatus() returned `id` for.
// Only one message shows at a time; a new showStatus() replaces the current one and restarts its timer.
import { useEffect } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { create } from "zustand";
import { EASE, INK } from "./ui";

type StatusState = { text: string; visible: boolean; onPress: (() => void) | null };
const useStatus = create<StatusState>(() => ({ text: "", visible: false, onPress: null }));

let timer: ReturnType<typeof setTimeout> | null = null;
let shownId = 0;

/** Returns an id for hideStatusIf(). */
export function showStatus(text: string, ms = 1600, onPress?: () => void): number {
  if (timer) clearTimeout(timer);
  timer = null;
  shownId += 1;
  useStatus.setState({ text, visible: true, onPress: onPress ?? null });
  if (ms > 0) timer = setTimeout(hideStatus, ms);
  return shownId;
}

/** Hides the pill only if no other message replaced the one shown as `id`. */
export function hideStatusIf(id: number | null | undefined): void {
  if (id != null && id === shownId && useStatus.getState().visible) hideStatus();
}

export function hideStatus(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  useStatus.setState({ visible: false, onPress: null });
}

export function StatusPill({ top }: { top: number }) {
  // hideStatus() keeps `text`, so the pill fades out with its last message.
  const { text, visible, onPress } = useStatus();

  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, { duration: visible ? 350 : 300, easing: EASE });
  }, [visible, on]);
  const style = useAnimatedStyle(() => ({
    opacity: on.value,
    transform: [{ translateY: (1 - on.value) * -8 }, { scale: 0.96 + on.value * 0.04 }],
  }));

  return (
    <Animated.View pointerEvents={visible && onPress ? "box-none" : "none"} style={[styles.wrap, { top }, style]}>
      <Pressable
        style={styles.pill}
        onPress={onPress ?? undefined}
        disabled={!onPress}
        accessibilityRole={onPress ? "button" : undefined}
        accessibilityLiveRegion="polite"
      >
        <Text style={styles.text} numberOfLines={1}>
          {text}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 30 },
  pill: {
    maxWidth: 300,
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 99,
    backgroundColor: "#ffffff",
    boxShadow: "0 1px 2px rgba(0,0,0,0.06), 0 6px 20px -8px rgba(0,0,0,0.18)",
  },
  text: { color: INK, fontSize: 13.5, fontWeight: "500" },
});
