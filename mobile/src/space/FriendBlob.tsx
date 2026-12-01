// One blob in the space (a friend, or you). It moves to `spot` with one smooth ease-out; with no
// spot it fades out where it was. Used for your own blob too (no name, long-press for /debug).
import { useEffect, useRef } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { Blob } from "../blob/Blob";
import type { Avatar } from "../blob/catalog";
import type { Spot } from "./layout";

export const MOVE = { duration: 600, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const FADE = { duration: 350, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const NAME_W = 120;

type Props = {
  avatar: Avatar;
  /** Shown under the blob while `showName` is true (field only). */
  name?: string;
  showName?: boolean;
  /** Screen position + size; undefined = hidden. */
  spot: Spot | undefined;
  /** The canvas is drawn at this size and scaled down, so it stays sharp at every layout size. */
  base: number;
  z: number;
  phase: number;
  onPress?: () => void;
  onLongPress?: () => void;
  delayLongPress?: number;
  // Seams for hold-to-talk (Task 19): unused for now.
  onPressIn?: () => void;
  onPressOut?: () => void;
  level?: SharedValue<number>;
  squeeze?: SharedValue<number>;
};

export function FriendBlob(p: Props) {
  const { spot, base } = p;
  const x = useSharedValue(spot?.x ?? 0);
  const y = useSharedValue(spot?.y ?? 0);
  const size = useSharedValue(spot ? spot.size : 0);
  const shown = useSharedValue(0);
  const nameOn = useSharedValue(0);
  const placed = useRef(spot !== undefined);

  useEffect(() => {
    if (spot) {
      if (!placed.current) {
        // First appearance: no flight from (0,0); just fade in where it belongs.
        x.value = spot.x;
        y.value = spot.y;
        size.value = spot.size;
        placed.current = true;
      } else {
        x.value = withTiming(spot.x, MOVE);
        y.value = withTiming(spot.y, MOVE);
        size.value = withTiming(spot.size, MOVE);
      }
      shown.value = withTiming(1, FADE);
    } else {
      shown.value = withTiming(0, FADE);
      size.value = withTiming(size.value * 0.6, MOVE);
    }
  }, [spot?.x, spot?.y, spot?.size]); // eslint-disable-line react-hooks/exhaustive-deps

  const nameVisible = !!(p.showName && spot && p.name);
  useEffect(() => {
    nameOn.value = withTiming(nameVisible ? 1 : 0, FADE);
  }, [nameVisible, nameOn]);

  const blobStyle = useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [
      { translateX: x.value - base / 2 },
      { translateY: y.value - base / 2 },
      { scale: size.value / base },
    ],
  }));
  const nameStyle = useAnimatedStyle(() => ({
    opacity: nameOn.value * shown.value,
    transform: [{ translateX: x.value - NAME_W / 2 }, { translateY: y.value + size.value / 2 + 6 }],
  }));

  return (
    <>
      <Animated.View
        pointerEvents={spot ? "auto" : "none"}
        style={[styles.blob, { width: base, height: base, zIndex: p.z }, blobStyle]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={p.onPress}
          onLongPress={p.onLongPress}
          delayLongPress={p.delayLongPress}
          onPressIn={p.onPressIn}
          onPressOut={p.onPressOut}
        >
          <Blob avatar={p.avatar} size={base} phase={p.phase} level={p.level} squeeze={p.squeeze} />
        </Pressable>
      </Animated.View>
      {p.name ? (
        <Animated.View pointerEvents="none" style={[styles.name, { zIndex: p.z }, nameStyle]}>
          <Text style={styles.nameText} numberOfLines={1}>
            {p.name}
          </Text>
        </Animated.View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  blob: { position: "absolute", left: 0, top: 0 },
  name: { position: "absolute", left: 0, top: 0, width: NAME_W, alignItems: "center" },
  nameText: { fontSize: 11.5, color: "#8d8e93" },
});
