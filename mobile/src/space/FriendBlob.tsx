// One blob in the space (a friend, or you). It moves to `spot` with one smooth ease-out; with no
// spot it fades out where it was. Used for your own blob too (no name, long-press for /debug).
// With `hold` (friends), the touch is driven entirely by the hold: tap = focus, hold = talk; no
// Pressable, so no onPress/onLongPress can fire alongside it.
import { useEffect, useRef, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, Vibration, View, type GestureResponderEvent } from "react-native";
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
import type { Spot } from "./layout";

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
  /** Live talk: they have the app open (eyes open), or away (drowsy). */
  awake?: boolean;
  /** Now and then glance up toward your blob in the corner (a friend who's here, in the field). */
  glance?: boolean;
  /**
   * Live talk: while holding this friend, your own blob waits here (root coordinates). Sliding the finger onto
   * it locks you in (hold.latch); until then the finger may wander anywhere without ending the hold.
   */
  seat?: Spot;
  /** Step back (faded) while you're holding someone else. */
  dim?: boolean;
  /** A second, quieter line under the name (e.g. "holds to talk", "on · hold to join"). */
  sub?: string;
  /** Screen readers: what this blob is (your own blob has no name), and extra actions (e.g. "talk live"). */
  label?: string;
  actions?: { name: string; label: string; run: () => void }[];
  /**
   * Without `hold`: dragging the blob away from where it sits (photos design §2.1: pull yourself out). Fires
   * once per touch, after which the touch is neither a tap nor a long press.
   */
  onPull?: () => void;
};

/** A pull starts once the finger has moved this far. */
const PULL_PX = 22;

export function FriendBlob(p: Props) {
  const { spot, base } = p;
  const x = useSharedValue(spot?.x ?? 0);
  const y = useSharedValue(spot?.y ?? 0);
  const size = useSharedValue(spot ? spot.size : 0);
  const shown = useSharedValue(0);
  const nameOn = useSharedValue(0);
  const placed = useRef(spot !== undefined);
  // Where the current touch started (page coords); null = no touch, or it already left.
  const touch = useRef<{ x: number; y: number; rx: number; ry: number } | null>(null);
  const spotNow = useRef(spot);
  useEffect(() => {
    spotNow.current = spot;
  }, [spot]);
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
      shown.value = withTiming(p.dim ? 0.25 : 1, FADE);
    } else {
      shown.value = withTiming(0, FADE);
      size.value = withTiming(size.value * 0.6, MOVE);
    }
  }, [spot?.x, spot?.y, spot?.size, p.dim]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const { hold } = p;
  const blob = (
    <Blob avatar={p.avatar} size={base} phase={p.phase} level={p.level} squeeze={p.squeeze} awake={p.awake} glance={p.glance} />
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
            accessibilityLabel={p.label ?? p.name}
            accessibilityActions={p.actions?.map(({ name, label }) => ({ name, label }))}
            onAccessibilityAction={(e) => p.actions?.find((a) => a.name === e.nativeEvent.actionName)?.run()}
            accessibilityHint={p.awake ? "tap to open, hold to talk; while talking, slide onto yourself to stay on" : "tap to open, hold to talk"}
            onAccessibilityTap={p.onPress}
            onStartShouldSetResponder={() => true}
            onResponderTerminationRequest={() => false}
            onResponderGrant={(e: GestureResponderEvent) => {
              // Where the finger is in root coordinates: the blob's center plus the offset within it (the view
              // is `base` wide, scaled to the spot's size).
              const sp = spotNow.current;
              const k = sp ? sp.size / base : 1;
              touch.current = {
                x: e.nativeEvent.pageX,
                y: e.nativeEvent.pageY,
                rx: (sp?.x ?? 0) + (e.nativeEvent.locationX - base / 2) * k,
                ry: (sp?.y ?? 0) + (e.nativeEvent.locationY - base / 2) * k,
              };
              hold.down();
            }}
            onResponderMove={(e: GestureResponderEvent) => {
              const t = touch.current;
              if (!t) return;
              const dx = e.nativeEvent.pageX - t.x;
              const dy = e.nativeEvent.pageY - t.y;
              // Live talk: your blob is waiting beside them. Reaching it locks you in; until then the finger
              // may travel anywhere (letting go away from it just sends the message).
              const seat = p.seat;
              if (seat && hold.talking()) {
                if (Math.hypot(t.rx + dx - seat.x, t.ry + dy - seat.y) < seat.size * 0.5 && hold.latch()) {
                  touch.current = null;
                  Vibration.vibrate(12);
                }
                return;
              }
              const d = Math.hypot(dx, dy);
              const out = Math.max(DRAG_MIN, sizeNow.current * DRAG_OUT);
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
        ) : p.onPull ? (
          <PullArea {...p}>{blob}</PullArea>
        ) : (
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityLabel={p.label ?? p.name}
            accessibilityActions={p.actions?.map(({ name, label }) => ({ name, label }))}
            onAccessibilityAction={(e) => p.actions?.find((a) => a.name === e.nativeEvent.actionName)?.run()}
            onPress={p.onPress}
            onLongPress={p.onLongPress}
            delayLongPress={p.delayLongPress}
          >
            {blob}
          </Pressable>
        )}
      </Animated.View>
      {p.name ? (
        <Animated.View pointerEvents="none" style={[styles.name, { zIndex: p.z }, nameStyle]}>
          <Text style={styles.nameText} numberOfLines={1}>
            {p.name}
          </Text>
          {p.sub ? (
            <Text style={styles.subText} numberOfLines={1}>
              {p.sub}
            </Text>
          ) : null}
        </Animated.View>
      ) : null}
    </>
  );
}

/** Tap, long press, or pull (your own blob). A responder, so a pull can't also become a tap. */
function PullArea(p: Props & { children: ReactNode }) {
  const t = useRef<{ x: number; y: number; done: boolean; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const clear = () => {
    if (t.current?.timer) clearTimeout(t.current.timer);
    t.current = null;
  };
  return (
    <View
      style={StyleSheet.absoluteFill}
      accessible
      accessibilityRole="button"
      accessibilityLabel={p.label ?? p.name}
      accessibilityActions={p.actions?.map(({ name, label }) => ({ name, label }))}
      onAccessibilityAction={(e) => p.actions?.find((a) => a.name === e.nativeEvent.actionName)?.run()}
      onAccessibilityTap={p.onPress}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e: GestureResponderEvent) => {
        clear();
        const cur = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY, done: false, timer: null as ReturnType<typeof setTimeout> | null };
        if (p.onLongPress)
          cur.timer = setTimeout(() => {
            cur.timer = null;
            if (cur.done) return;
            cur.done = true;
            p.onLongPress?.();
          }, p.delayLongPress ?? 500);
        t.current = cur;
      }}
      onResponderMove={(e: GestureResponderEvent) => {
        const cur = t.current;
        if (!cur || cur.done) return;
        if (Math.hypot(e.nativeEvent.pageX - cur.x, e.nativeEvent.pageY - cur.y) < PULL_PX) return;
        cur.done = true;
        if (cur.timer) clearTimeout(cur.timer);
        cur.timer = null;
        Vibration.vibrate(10);
        p.onPull?.();
      }}
      onResponderRelease={() => {
        const cur = t.current;
        clear();
        if (cur && !cur.done) p.onPress?.();
      }}
      onResponderTerminate={clear}
    >
      {p.children}
    </View>
  );
}

const styles = StyleSheet.create({
  blob: { position: "absolute", left: 0, top: 0 },
  name: { position: "absolute", left: 0, top: 0, width: NAME_W, alignItems: "center" },
  nameText: { fontSize: 11.5, color: "#8d8e93" },
  subText: { fontSize: 11, color: "#b1b2b6", marginTop: 1 },
});
