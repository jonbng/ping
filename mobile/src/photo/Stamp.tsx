// A photo in the thread (photos design §3): a rounded stamp, a little tilted, framed in the bubble's color.
// Until the message is heard (or the photo seen) it's blurred and washed in their color; then it develops.
import { Image } from "expo-image";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { api } from "../state/session";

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
  /** Not yet developed: their photo you haven't heard or seen. */
  undeveloped: boolean;
  frame: string;
  wash: string;
  onOpen: () => void;
};

export function Stamp({ msgId, undeveloped, frame, wash, onOpen }: Props) {
  const src = useMemo(() => api.photoSource(msgId), [msgId]);
  // The blurred layer is only worth loading for a photo that started out undeveloped.
  const [blurred] = useState(undeveloped);
  const dev = useSharedValue(undeveloped ? 0 : 1);
  useEffect(() => {
    dev.value = withTiming(undeveloped ? 0 : 1, DEVELOP);
  }, [undeveloped, dev]);
  const sharp = useAnimatedStyle(() => ({ opacity: dev.value }));
  const washStyle = useAnimatedStyle(() => ({ opacity: (1 - dev.value) * WASH }));
  const tilt = tiltOf(msgId);

  return (
    <Pressable
      onPress={onOpen}
      accessibilityRole="imagebutton"
      accessibilityLabel={undeveloped ? "a photo, not seen yet: tap to open" : "a photo: tap to open"}
      style={[styles.stamp, { backgroundColor: frame, transform: [{ rotate: `${tilt}deg` }] }]}
    >
      <Animated.View style={styles.inner}>
        {blurred ? <Image source={src} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={24} /> : null}
        <Animated.View style={[StyleSheet.absoluteFill, sharp]}>
          <Image source={src} style={StyleSheet.absoluteFill} contentFit="cover" transition={200} />
        </Animated.View>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: wash }, washStyle]} />
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  stamp: { width: SIZE, height: SIZE, padding: 4, borderRadius: 22, marginBottom: 4 },
  inner: { flex: 1, borderRadius: 18, overflow: "hidden", backgroundColor: "#00000010" },
});
