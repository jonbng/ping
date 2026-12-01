// A block of UI that fades + rises in for one state of the space and is untouchable when hidden.
import { useEffect } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

const EASE = Easing.bezier(0.22, 1, 0.36, 1);

export function Reveal({
  visible,
  style,
  children,
}: {
  visible: boolean;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, { duration: visible ? 550 : 450, easing: EASE });
  }, [visible, on]);
  const a = useAnimatedStyle(() => ({ opacity: on.value, transform: [{ translateY: (1 - on.value) * 10 }] }));
  // "auto" (not box-none) while shown: taps in the gaps don't fall through to the background.
  return (
    <Animated.View pointerEvents={visible ? "auto" : "none"} style={[style, a]}>
      {children}
    </Animated.View>
  );
}
