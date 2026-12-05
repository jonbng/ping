// A photo open large over the space (photos design §3). A tap anywhere (or back) puts it back.
import { Image } from "expo-image";
import { useEffect, useState } from "react";
import { BackHandler, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { BG, EASE } from "../space/ui";
import { api } from "../state/session";
import { usePhoto } from "./state";

const FADE = { duration: 300, easing: EASE };

export function PhotoViewer() {
  const id = usePhoto((s) => s.viewing);
  const { width, height } = useWindowDimensions();
  // Keep showing the last photo while it fades out.
  const [shown, setShown] = useState(id);
  if (id && id !== shown) setShown(id);

  const on = useSharedValue(0);
  useEffect(() => {
    on.value = id ? withSpring(1, { damping: 16, stiffness: 170 }) : withTiming(0, FADE);
  }, [id, on]);
  useEffect(() => {
    if (!id) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      usePhoto.getState().view(null);
      return true;
    });
    return () => sub.remove();
  }, [id]);

  const fade = useAnimatedStyle(() => ({ opacity: Math.min(1, on.value) }));
  const grow = useAnimatedStyle(() => ({ transform: [{ scale: 0.86 + 0.14 * on.value }] }));

  return (
    <Animated.View pointerEvents={id ? "auto" : "none"} style={[StyleSheet.absoluteFill, styles.root, fade]}>
      <Pressable style={StyleSheet.absoluteFill} onPress={() => usePhoto.getState().view(null)} accessibilityLabel="close the photo">
        <View style={[StyleSheet.absoluteFill, styles.veil]} />
        {shown ? (
          <Animated.View style={[styles.frame, { width: width - 28, height: height * 0.74, top: height * 0.11 }, grow]}>
            <Image source={api.photoSource(shown)} style={StyleSheet.absoluteFill} contentFit="contain" transition={150} />
          </Animated.View>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { zIndex: 45 },
  veil: { backgroundColor: BG, opacity: 0.97 },
  frame: { position: "absolute", left: 14 },
});
