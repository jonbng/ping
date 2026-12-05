// A block of UI that fades + rises in for one state of the space and is untouchable when hidden.
// `delay` staggers a second block a beat behind the first on the way in (never on the way out).
import { useEffect } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { EASE } from "./ui";

export function Reveal({
  visible,
  style,
  delay = 0,
  children,
}: {
  visible: boolean;
  style?: StyleProp<ViewStyle>;
  delay?: number;
  children: React.ReactNode;
}) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = visible
      ? withDelay(delay, withTiming(1, { duration: 550, easing: EASE }))
      : withTiming(0, { duration: 350, easing: EASE });
  }, [visible, on, delay]);
  const a = useAnimatedStyle(() => ({ opacity: on.value, transform: [{ translateY: (1 - on.value) * 10 }] }));
  // "auto" (not box-none) while shown: taps in the gaps don't fall through to the background.
  return (
    <Animated.View pointerEvents={visible ? "auto" : "none"} style={[style, a]}>
      {children}
    </Animated.View>
  );
}
