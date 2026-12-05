// The unheard marker (spec §5.3): a 10 px droplet in the friend's color circling their blob, once per 5 s,
// linear and continuous, while they have messages you haven't heard. It fades in and out (no pop).
// Follows the blob's own animated center/size, so it rides along when the blob moves.
import { useEffect } from "react";
import { StyleSheet } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

const D = 10;
const ORBIT_MS = 5000;
const FADE = { duration: 450, easing: Easing.bezier(0.22, 1, 0.36, 1) };

type Props = {
  visible: boolean;
  color: string;
  /** The blob's animated center and size (screen px) and its own opacity. */
  x: SharedValue<number>;
  y: SharedValue<number>;
  size: SharedValue<number>;
  shown: SharedValue<number>;
  z: number;
};

export function UnheardDrop({ visible, color, x, y, size, shown, z }: Props) {
  const on = useSharedValue(0);
  const angle = useSharedValue(0);

  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, FADE);
    if (!visible) {
      // Let the fade finish, then stop circling.
      const t = setTimeout(() => cancelAnimation(angle), FADE.duration + 50);
      return () => clearTimeout(t);
    }
    angle.value = angle.value % (2 * Math.PI);
    angle.value = withRepeat(
      withTiming(angle.value + 2 * Math.PI, { duration: ORBIT_MS, easing: Easing.linear }),
      -1,
      false,
    );
  }, [visible, on, angle]);

  useEffect(() => () => cancelAnimation(angle), [angle]);

  const style = useAnimatedStyle(() => {
    // The blob body is ~0.4 × size around (0.5, 0.52); circle just outside it.
    const r = size.value * 0.46 + 5;
    const cx = x.value;
    const cy = y.value + size.value * 0.02;
    return {
      opacity: on.value * shown.value,
      transform: [
        { translateX: cx + Math.cos(angle.value) * r - D / 2 },
        { translateY: cy + Math.sin(angle.value) * r - D / 2 },
      ],
    };
  });

  return (
    <Animated.View pointerEvents="none" style={[styles.drop, { backgroundColor: color, zIndex: z }, style]} />
  );
}

const styles = StyleSheet.create({
  drop: { position: "absolute", left: 0, top: 0, width: D, height: D, borderRadius: D / 2 },
});
