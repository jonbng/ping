// One blob in the space (a friend, or you). It moves to `spot` with one smooth ease-out; with no
// spot it fades out where it was. Used for your own blob too (no name, long-press for /debug).
// With `hold` (friends), the touch is driven entirely by the hold: tap = focus, hold = talk; no
// Pressable, so no onPress/onLongPress can fire alongside it.
import { useEffect, useRef } from "react";
import { Pressable, StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { Blob } from "../blob/Blob";
import type { Avatar } from "../blob/catalog";
import type { Hold } from "../talk/hold";
import { isLatchSlide, LATCH_DX } from "../talk/live";
import type { Spot } from "./layout";
import { UnheardDrop } from "./UnheardDrop";

export const MOVE = { duration: 600, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const FADE = { duration: 350, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const NAME_W = 120;
/** A finger that wanders this far (× the blob's size, at least DRAG_MIN px) has left the blob. */
const DRAG_OUT = 0.6;
const DRAG_MIN = 48;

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
  /** Without `hold`: a tap. With `hold`: only the accessibility activation (the hold does the tap). */
  onPress?: () => void;
  onLongPress?: () => void;
  delayLongPress?: number;
  /** Tap vs hold (talk). Replaces the Pressable. */
  hold?: Hold;
  level?: SharedValue<number>;
  squeeze?: SharedValue<number>;
  /** Messages from them you haven't heard: the droplet circles the blob. */
  unheard?: boolean;
  /** Live talk (spec §5.1): they're here (wider eyes), so a sideways slide during a hold latches (§5.3). */
  awake?: boolean;
  /** Live talk (spec §5.3): this person's mic is latched; a small mark sits at the blob's side. */
  latched?: boolean;
  /** Accessibility: the latch mark's label and action (your own blob: hang up). */
  latchLabel?: string;
};

export function FriendBlob(p: Props) {
  const { spot, base } = p;
  const x = useSharedValue(spot?.x ?? 0);
  const y = useSharedValue(spot?.y ?? 0);
  const size = useSharedValue(spot ? spot.size : 0);
  const shown = useSharedValue(0);
  const nameOn = useSharedValue(0);
  const placed = useRef(spot !== undefined);
  // Where the current touch started (page coords); null = no touch, or it already left.
  const touch = useRef<{ x: number; y: number } | null>(null);
  const sizeNow = useRef(spot?.size ?? 0);
  useEffect(() => {
    if (spot) sizeNow.current = spot.size;
  }, [spot]);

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
  const latchOn = useSharedValue(p.latched ? 1 : 0);
  useEffect(() => {
    latchOn.value = withTiming(p.latched ? 1 : 0, FADE);
  }, [p.latched, latchOn]);
  const markStyle = useAnimatedStyle(() => ({
    opacity: latchOn.value * shown.value,
    transform: [
      { translateX: x.value + size.value * 0.42 },
      { translateY: y.value - MARK_H / 2 },
      { scaleX: 0.6 + 0.4 * latchOn.value },
    ],
  }));
  const nameStyle = useAnimatedStyle(() => ({
    opacity: nameOn.value * shown.value,
    transform: [{ translateX: x.value - NAME_W / 2 }, { translateY: y.value + size.value / 2 + 6 }],
  }));

  const { hold } = p;
  const blob = (
    <Blob avatar={p.avatar} size={base} phase={p.phase} level={p.level} squeeze={p.squeeze} awake={p.awake} />
  );

  return (
    <>
      <Animated.View
        pointerEvents={spot ? "auto" : "none"}
        style={[styles.blob, { width: base, height: base, zIndex: p.z }, blobStyle]}
      >
        {hold ? (
          <View
            style={StyleSheet.absoluteFill}
            accessible
            accessibilityRole="button"
            accessibilityLabel={p.name}
            accessibilityHint={p.awake ? "tap to open, hold to talk, slide sideways while talking for hands-free" : "tap to open, hold to talk"}
            onAccessibilityTap={p.onPress}
            onStartShouldSetResponder={() => true}
            onResponderTerminationRequest={() => false}
            onResponderGrant={(e: GestureResponderEvent) => {
              touch.current = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY };
              hold.down();
            }}
            onResponderMove={(e: GestureResponderEvent) => {
              const t = touch.current;
              if (!t) return;
              const dx = e.nativeEvent.pageX - t.x;
              const dy = e.nativeEvent.pageY - t.y;
              // Live talk: sliding sideways while talking to someone who's here goes hands-free.
              const latchable = p.awake === true && hold.talking();
              if (latchable && isLatchSlide(dx, dy) && hold.latch()) {
                touch.current = null;
                return;
              }
              const d = Math.hypot(dx, dy);
              const out = Math.max(DRAG_MIN, sizeNow.current * DRAG_OUT, latchable ? LATCH_DX + 24 : 0);
              if (d > out) {
                touch.current = null;
                hold.leave();
              }
            }}
            onResponderRelease={() => {
              if (!touch.current) return;
              touch.current = null;
              hold.up();
            }}
            onResponderTerminate={() => {
              if (!touch.current) return;
              touch.current = null;
              hold.leave();
            }}
          >
            {blob}
          </View>
        ) : (
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={p.onPress}
            onLongPress={p.onLongPress}
            delayLongPress={p.delayLongPress}
          >
            {blob}
          </Pressable>
        )}
      </Animated.View>
      {p.unheard !== undefined ? (
        <UnheardDrop
          visible={p.unheard && !!spot}
          color={p.avatar.color}
          x={x}
          y={y}
          size={size}
          shown={shown}
          z={p.z}
        />
      ) : null}
      <Animated.View
        pointerEvents="none"
        accessible={!!p.latched}
        accessibilityLabel={p.latched ? p.latchLabel : undefined}
        style={[styles.mark, { zIndex: p.z + 1, backgroundColor: inkMark }, markStyle]}
      />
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

const MARK_W = 9;
const MARK_H = 16;
const inkMark = "#1d1e22";

const styles = StyleSheet.create({
  blob: { position: "absolute", left: 0, top: 0 },
  // The latch: a small flat half-pill hooked onto the blob's side (spec §5.3). No gloss, no glow.
  mark: {
    position: "absolute",
    left: 0,
    top: 0,
    width: MARK_W,
    height: MARK_H,
    borderTopRightRadius: MARK_H / 2,
    borderBottomRightRadius: MARK_H / 2,
  },
  name: { position: "absolute", left: 0, top: 0, width: NAME_W, alignItems: "center" },
  nameText: { fontSize: 11.5, color: "#8d8e93" },
});
