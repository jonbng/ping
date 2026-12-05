// Your blob as the camera (photos design §2.1–2.2). The live camera sits over your blob, cut to its shape:
// a Skia layer paints the background everywhere outside the shape (the space is one flat color, so painting
// over is a mask), with a thin ring in your color. Press = squeeze; release = a flash and a shot.
//
// The camera view itself never moves, fades or scales: on Android its surface ignores opacity and transforms,
// so animating it shows the preview poking out past the shape. Everything that animates is drawn over it: a
// copy of your blob that fades away once the camera is live, and the mask, which squeezes.
import { Canvas, FillType, Group, Path, Skia, vec, type SkPath } from "@shopify/react-native-skia";
import { CameraView, Camera, type CameraType } from "expo-camera";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, Vibration, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { Blob } from "../blob/Blob";
import { SHAPES, type Avatar } from "../blob/catalog";
import { shapePath } from "../blob/geometry";
import type { Spot } from "../space/layout";
import { showStatus } from "../space/StatusPill";
import { BG, EASE, MUTED } from "../space/ui";
import { oneAtATime } from "./perms";
import type { Source } from "./state";

/** Your blob's flight to the middle (FriendBlob's MOVE) plus a beat: the lens opens where it landed. */
const OPEN_AFTER_MS = 640;
const FADE = { duration: 420, easing: EASE };
const PRESS_IN = { duration: 110, easing: EASE };
const PRESS_OUT = { damping: 10, stiffness: 280 };
/** The squeeze: the shape shrinks by this much while pressed. */
const SQUEEZE = 0.08;
const RING = 3;

/** Everything around the blob (a margin wide enough to stay covered while squeezed), as one even-odd path. */
export function maskPath(shape: Avatar["shape"]): SkPath {
  return Skia.PathBuilder.Make()
    .addRect(Skia.XYWHRect(-60, -60, 220, 220))
    .addPath(Skia.Path.MakeFromSVGString(shapePath(SHAPES[shape]))!)
    .setFillType(FillType.EvenOdd) // the rect minus the blob
    .detach();
}

type Props = {
  avatar: Avatar;
  /** Your blob's spot (root coordinates) while the lens is open. */
  spot: Spot | undefined;
  open: boolean;
  onShot: (s: Source) => void;
};

export function Lens({ avatar, spot, open, onShot }: Props) {
  const [live, setLive] = useState(false);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [facing, setFacing] = useState<CameraType>("back");
  const cam = useRef<CameraView>(null);
  const busy = useRef(false);

  const ready = useSharedValue(0);
  const press = useSharedValue(0);
  const flash = useSharedValue(0);

  // Open: ask for the camera (once), then open it once your blob has landed. Close: gone at once (your blob
  // underneath flies back to its corner).
  useEffect(() => {
    if (!open) return;
    let gone = false;
    void (async () => {
      const p = await oneAtATime(async () => {
        const have = await Camera.getCameraPermissionsAsync();
        return !have.granted && have.canAskAgain ? Camera.requestCameraPermissionsAsync() : have;
      });
      if (gone) return;
      setAllowed(p.granted);
      if (!p.granted) showStatus("Ping needs the camera for that · your photos still work", 2400);
    })();
    const t = setTimeout(() => !gone && setLive(true), OPEN_AFTER_MS);
    return () => {
      gone = true;
      clearTimeout(t);
      setLive(false);
      ready.set(0);
      press.set(0);
    };
  }, [open, ready, press]);

  const mask = useMemo(() => maskPath(avatar.shape), [avatar.shape]);
  const ring = useMemo(() => Skia.Path.MakeFromSVGString(shapePath(SHAPES[avatar.shape]))!, [avatar.shape]);
  const squeeze = useDerivedValue(() => [{ scale: 1 - SQUEEZE * press.value }]);

  const coverStyle = useAnimatedStyle(() => ({ opacity: 1 - ready.value, transform: [{ scale: 1 - SQUEEZE * press.value }] }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: flash.value }));
  const hint = useSharedValue(0);
  useEffect(() => {
    hint.set(withTiming(live ? 1 : 0, FADE));
  }, [live, hint]);
  const hintStyle = useAnimatedStyle(() => ({ opacity: hint.value }));

  const shoot = async () => {
    if (busy.current || !cam.current || ready.get() < 0.9) return;
    busy.current = true;
    flash.set(withSequence(withTiming(0.95, { duration: 40 }), withTiming(0, { duration: 360, easing: EASE })));
    Vibration.vibrate(14);
    try {
      const pic = await cam.current.takePictureAsync({ quality: 0.85, shutterSound: false });
      if (pic) onShot({ id: `shot-${Date.now()}`, uri: pic.uri, w: pic.width, h: pic.height });
    } catch (e) {
      console.warn("takePicture failed", e);
      showStatus("couldn't take that");
    } finally {
      busy.current = false;
    }
  };

  if (!spot || !live) return null;
  const size = spot.size;
  const left = spot.x - size / 2;
  const top = spot.y - size / 2;
  const k = size / 100;

  return (
    <>
      <View
        pointerEvents={allowed ? "auto" : "none"}
        style={[styles.lens, { left, top, width: size, height: size }]}
        accessible
        accessibilityRole="button"
        accessibilityLabel="take a photo"
        onAccessibilityTap={() => void shoot()}
        onStartShouldSetResponder={() => true}
        onResponderGrant={() => {
          press.set(withTiming(1, PRESS_IN));
        }}
        onResponderRelease={() => {
          press.set(withSpring(0, PRESS_OUT));
          void shoot();
        }}
        onResponderTerminate={() => {
          press.set(withTiming(0, PRESS_IN));
        }}
      >
        {allowed ? (
          <CameraView
            ref={cam}
            style={StyleSheet.absoluteFill}
            facing={facing}
            animateShutter={false}
            onCameraReady={() => {
              ready.set(withTiming(1, FADE));
            }}
            onMountError={(e) => {
              console.warn("camera failed", e);
              showStatus("couldn't open the camera");
            }}
          />
        ) : null}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.flash, flashStyle]} />
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          <Group transform={[{ scale: k }]}>
            <Group origin={vec(50, 50)} transform={squeeze}>
              <Path path={mask} color={BG} />
              <Path path={ring} style="stroke" strokeWidth={RING / k} color={avatar.color} />
            </Group>
          </Group>
        </Canvas>
        {/* Your blob, until the camera is live: its eyes "open into" the lens. */}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, coverStyle]}>
          <Blob avatar={avatar} size={size} />
        </Animated.View>
      </View>
      <Animated.View pointerEvents="box-none" style={[styles.hintRow, { top: top + size + 6, left: spot.x - 120 }, hintStyle]}>
        <Text style={styles.hint}>{allowed === false ? "pick a photo below" : "squeeze to snap"}</Text>
        {allowed ? (
          <Pressable hitSlop={12} onPress={() => setFacing((f) => (f === "back" ? "front" : "back"))} accessibilityRole="button">
            <Text style={[styles.hint, styles.flip]}>flip</Text>
          </Pressable>
        ) : null}
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create({
  lens: { position: "absolute", zIndex: 25 },
  flash: { backgroundColor: "#ffffff" },
  hintRow: { position: "absolute", width: 240, flexDirection: "row", justifyContent: "center", gap: 14, zIndex: 25 },
  hint: { fontSize: 12.5, color: MUTED },
  flip: { textDecorationLine: "underline" },
});
