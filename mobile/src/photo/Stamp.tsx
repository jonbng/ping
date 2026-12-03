// A photo in the thread (photos design §3): a rounded stamp, a little tilted, framed in the bubble's color.
// Until it's been seen it's blurred and washed in their color; then it develops. A tap lifts it out of the
// thread into the large view (Viewer.tsx), which flies back here when it closes; meanwhile the stamp is empty.
import { Image } from "expo-image";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { api } from "../state/session";
import { usePhoto } from "./state";

const SIZE = 156;
const DEVELOP = { duration: 1500, easing: Easing.bezier(0.33, 0, 0.2, 1) };
const WASH = 0.42;

/** -2.5° … 2.5°, the same every time for a message. */
function tiltOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return ((Math.abs(h) % 51) - 25) / 10;
}

type Props = {
  msgId: string;
  /** Not yet developed: their photo you haven't seen. */
  undeveloped: boolean;
  frame: string;
  wash: string;
  /** A soft tint of the sender's color (the bloom when it opens). */
  color: string;
  /** Opened (after it starts flying out). */
  onOpen: () => void;
};

export function Stamp({ msgId, undeveloped, frame, wash, color, onOpen }: Props) {
  const src = useMemo(() => api.photoSource(msgId), [msgId]);
  const out = usePhoto((s) => s.viewing?.msgId === msgId);
  const inner = useRef<ComponentRef<typeof View>>(null);
  const aspect = useRef(1);
  // The blurred layer is only worth loading for a photo that started out undeveloped.
  const [blurred] = useState(undeveloped);
  const dev = useSharedValue(undeveloped ? 0 : 1);
  useEffect(() => {
    dev.set(withTiming(undeveloped ? 0 : 1, DEVELOP));
  }, [undeveloped, dev]);
  const sharp = useAnimatedStyle(() => ({ opacity: dev.value }));
  const washStyle = useAnimatedStyle(() => ({ opacity: (1 - dev.value) * WASH }));
  const tilt = tiltOf(msgId);

  const open = () => {
    inner.current?.measureInWindow((x, y, w, h) => {
      if (!w || !h) return;
      usePhoto.getState().view({ msgId, from: { x, y, w, h }, tilt, aspect: aspect.current, color });
      onOpen();
    });
  };

  return (
    <Pressable
      onPress={open}
      accessibilityRole="imagebutton"
      accessibilityLabel={undeveloped ? "a photo, not seen yet: tap to open" : "a photo: tap to open"}
      style={[styles.stamp, { backgroundColor: frame, transform: [{ rotate: `${tilt}deg` }] }]}
    >
      <View ref={inner} collapsable={false} style={[styles.inner, out && styles.empty]}>
        {blurred ? <Image source={src} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={24} /> : null}
        <Animated.View style={[StyleSheet.absoluteFill, sharp]}>
          <Image
            source={src}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            transition={200}
            onLoad={(e) => {
              if (e.source.width && e.source.height) aspect.current = e.source.width / e.source.height;
            }}
          />
        </Animated.View>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: wash }, washStyle]} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  stamp: { width: SIZE, height: SIZE, padding: 4, borderRadius: 22, marginBottom: 4 },
  inner: { flex: 1, borderRadius: 18, overflow: "hidden", backgroundColor: "#00000010" },
  /** While it's open large: an empty hollow where it was. */
  empty: { opacity: 0 },
});
