// Your blob as the camera (photos design §2.1–2.2). The live camera sits over your blob, cut to its shape:
// a Skia layer paints the background everywhere outside the shape (the space is one flat color, so painting
// over is a mask), with a thin ring in your color. Press = squeeze; release = a blink and a shot.
import { Canvas, FillType, Group, Path, Skia, type SkPath } from "@shopify/react-native-skia";
import { CameraView, Camera, type CameraType } from "expo-camera";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, Vibration } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";
import { SHAPES, type Avatar } from "../blob/catalog";
import { shapePath } from "../blob/geometry";
import type { Spot } from "../space/layout";
import { showStatus } from "../space/StatusPill";
import { BG, EASE, MUTED } from "../space/ui";
import { oneAtATime } from "./perms";
import type { Source } from "./state";

/** Wait for your blob's flight to the middle before the camera opens in it. */
const OPEN_AFTER_MS = 420;
const FADE = { duration: 380, easing: EASE };
const PRESS_IN = { duration: 120, easing: EASE };
/** The squeeze: the lens shrinks by this much while pressed. */
const SQUEEZE = 0.07;
const RING = 3;

/** Outside the blob, in its 100 × 100 design box (with margin), as one even-odd path. */
function maskPath(shape: Avatar["shape"]): SkPath {
  return Skia.PathBuilder.Make()
    .addRect(Skia.XYWHRect(-4, -4, 108, 108))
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

  // Open: ask for the camera (once), then mount it after the flight. Close: unmount at once.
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
      if (!p.granted) showStatus("Talkie needs the camera for that · your photos still work", 2400);
    })();
    const t = setTimeout(() => !gone && setLive(true), OPEN_AFTER_MS);
    return () => {
      gone = true;
      clearTimeout(t);
      setLive(false);
    };
  }, [open]);

  const ready = useSharedValue(0);
  const press = useSharedValue(0);
  const flash = useSharedValue(0);
  useEffect(() => {
    if (!live || !allowed) ready.set(withTiming(0, { duration: 160 }));
  }, [live, allowed, ready]);

  const mask = useMemo(() => maskPath(avatar.shape), [avatar.shape]);
  const ring = useMemo(() => Skia.Path.MakeFromSVGString(shapePath(SHAPES[avatar.shape]))!, [avatar.shape]);

  const style = useAnimatedStyle(() => ({ opacity: ready.value, transform: [{ scale: 1 - SQUEEZE * press.value }] }));
  const flashStyle = useAnimatedStyle(() => ({ opacity: flash.value }));
  const hint = useSharedValue(0);
  useEffect(() => {
    hint.set(withTiming(open ? 1 : 0, FADE));
  }, [open, hint]);
  const hintStyle = useAnimatedStyle(() => ({ opacity: hint.value }));

  const shoot = async () => {
    if (busy.current || !cam.current || ready.get() < 0.5) return;
    busy.current = true;
    flash.set(withSequence(withTiming(1, { duration: 50 }), withTiming(0, { duration: 340, easing: EASE })));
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

  if (!spot) return null;
  const size = spot.size;
  const left = spot.x - size / 2;
  const top = spot.y - size / 2;
  const k = size / 100;

  return (
    <>
      <Animated.View
        pointerEvents={open && allowed ? "auto" : "none"}
        style={[styles.lens, { left, top, width: size, height: size }, style]}
        accessible
        accessibilityRole="button"
        accessibilityLabel="take a photo"
        onAccessibilityTap={() => void shoot()}
        onStartShouldSetResponder={() => true}
        onResponderGrant={() => {
          press.set(withTiming(1, PRESS_IN));
        }}
        onResponderRelease={() => {
          press.set(withSpring(0, { damping: 9, stiffness: 260 }));
          void shoot();
        }}
        onResponderTerminate={() => {
          press.set(withTiming(0, PRESS_IN));
        }}
      >
        {live && allowed ? (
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
            <Path path={mask} color={BG} />
            <Path path={ring} style="stroke" strokeWidth={RING / k} color={avatar.color} />
          </Group>
        </Canvas>
      </Animated.View>
      <Animated.View
        pointerEvents={open ? "box-none" : "none"}
        style={[styles.hintRow, { top: top + size + 6, left: spot.x - 120 }, hintStyle]}
      >
        <Text style={styles.hint}>{allowed === false ? "pick a photo below" : "squeeze to snap"}</Text>
        {allowed ? (
          <Pressable hitSlop={10} onPress={() => setFacing((f) => (f === "back" ? "front" : "back"))} accessibilityRole="button">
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
