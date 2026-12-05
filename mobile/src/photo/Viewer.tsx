// A photo open large (photos design §3). It lifts out of its stamp in the thread: flies to the middle, untilts
// and grows to its own shape, with a soft bloom of the sender's color behind it as the space fades back. A tap
// (or back) flies it home into its stamp; so does flicking it away up or down. A small drag springs back.
import { Image } from "expo-image";
import { useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, StyleSheet, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { BG } from "../space/ui";
import { api } from "../state/session";
import { usePhoto, type Opened } from "./state";

const OPEN = { damping: 17, stiffness: 150, mass: 0.9 };
const CLOSE_MS = 300;
const CLOSE = { duration: CLOSE_MS, easing: Easing.bezier(0.4, 0, 0.2, 1) };
/** Dragged this far, it closes on release. */
const FLICK_PX = 110;
const TAP_PX = 8;
const RADIUS_FROM = 18;
const RADIUS_TO = 16;

export function PhotoViewer() {
  const v = usePhoto((s) => s.viewing);
  const { width: W, height: H } = useWindowDimensions();
  // The open photo, kept while it flies home (the store's `viewing` clears when it lands).
  const [shown, setShown] = useState<Opened | null>(v);
  if (v && v !== shown) setShown(v);
  const closing = useRef(false);

  const t = useSharedValue(0);
  const drag = useSharedValue(0);

  useEffect(() => {
    if (!v) return;
    closing.current = false;
    t.set(0);
    drag.set(0);
    t.set(withSpring(1, OPEN));
  }, [v, t, drag]);

  const close = () => {
    if (closing.current) return;
    closing.current = true;
    t.set(withTiming(0, CLOSE));
    drag.set(withTiming(0, CLOSE));
    setTimeout(() => {
      usePhoto.getState().view(null);
      setShown(null);
    }, CLOSE_MS);
  };
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });

  useEffect(() => {
    if (!v) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeRef.current();
      return true;
    });
    return () => sub.remove();
  }, [v]);

  // Where it ends up: as large as fits, in its own proportions, a little above the middle.
  const to = useMemo(() => {
    const a = shown?.aspect ?? 1;
    const maxW = W - 28;
    const maxH = H * 0.74;
    const w = Math.min(maxW, maxH * a);
    const h = w / a;
    return { x: (W - w) / 2, y: H * 0.47 - h / 2, w, h };
  }, [shown?.aspect, W, H]);
  const from = shown?.from ?? { x: W / 2, y: H / 2, w: 0, h: 0 };
  const tilt = shown?.tilt ?? 0;
  const bloomSize = Math.hypot(W, H) * 1.2;

  const photo = useAnimatedStyle(() => {
    const k = t.value;
    const w = from.w + (to.w - from.w) * k;
    const h = from.h + (to.h - from.h) * k;
    return {
      left: from.x + (to.x - from.x) * k,
      top: from.y + (to.y - from.y) * k + drag.value,
      width: w,
      height: h,
      borderRadius: RADIUS_FROM + (RADIUS_TO - RADIUS_FROM) * Math.min(1, k),
      transform: [{ rotate: `${tilt * (1 - Math.min(1, k))}deg` }],
    };
  });
  const veil = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.max(0, t.value)) * 0.97 * (1 - Math.min(0.6, Math.abs(drag.value) / 400)),
  }));
  // The bloom: a wash of their color that swells from the stamp and fades as the photo lands.
  const bloom = useAnimatedStyle(() => {
    const k = Math.min(1, Math.max(0, t.value));
    const cx = from.x + from.w / 2 + (W / 2 - (from.x + from.w / 2)) * k;
    const cy = from.y + from.h / 2 + (to.y + to.h / 2 - (from.y + from.h / 2)) * k;
    return {
      opacity: Math.sin(Math.PI * k) * 0.55 + k * 0.12,
      left: cx - bloomSize / 2,
      top: cy - bloomSize / 2,
      transform: [{ scale: 0.05 + 0.95 * k }],
    };
  });

  const touch = useRef<{ y: number; moved: number } | null>(null);
  const onGrant = (e: GestureResponderEvent) => {
    touch.current = { y: e.nativeEvent.pageY, moved: 0 };
  };
  const onMove = (e: GestureResponderEvent) => {
    const tc = touch.current;
    if (!tc || closing.current) return;
    const dy = e.nativeEvent.pageY - tc.y;
    tc.moved = Math.max(tc.moved, Math.abs(dy));
    drag.set(dy);
  };
  const onRelease = () => {
    const tc = touch.current;
    touch.current = null;
    if (!tc || closing.current) return;
    if (tc.moved < TAP_PX || Math.abs(drag.get()) > FLICK_PX) return close();
    drag.set(withSpring(0, { damping: 14, stiffness: 220 }));
  };

  if (!shown) return null;
  const src = api.photoSource(shown.msgId);

  return (
    <View
      style={[StyleSheet.absoluteFill, styles.root]}
      pointerEvents={v ? "auto" : "none"}
      accessibilityLabel="the photo: tap to close"
      onStartShouldSetResponder={() => true}
      onResponderGrant={onGrant}
      onResponderMove={onMove}
      onResponderRelease={onRelease}
      onResponderTerminate={onRelease}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.veil, veil]} />
      <Animated.View
        pointerEvents="none"
        style={[styles.bloom, { width: bloomSize, height: bloomSize, borderRadius: bloomSize / 2, backgroundColor: shown.color }, bloom]}
      />
      <Animated.View pointerEvents="none" style={[styles.photo, photo]}>
        <Image source={src} style={StyleSheet.absoluteFill} contentFit="cover" />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { zIndex: 45 },
  veil: { backgroundColor: BG },
  bloom: { position: "absolute" },
  photo: { position: "absolute", overflow: "hidden", backgroundColor: "#00000010" },
});
