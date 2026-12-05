// Scanning a friend's Ping code: your blob becomes the camera (like the photo lens), and you point it at their
// code. Stills are taken quietly in a loop and read in JS (photo.ts → read.ts); the first good read freezes the
// lens, buzzes, and hands the code to Space, which adds the friend. A code that fails (not found, already
// friends) is skipped for a few seconds so the loop doesn't hammer the relay.
import { Canvas, Circle, Group, Path, Skia, vec } from "@shopify/react-native-skia";
import { Camera, CameraView } from "expo-camera";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, Text, Vibration, View } from "react-native";
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue, withRepeat, withSequence, withTiming } from "react-native-reanimated";
import { Blob } from "../blob/Blob";
import { SHAPES, type Avatar } from "../blob/catalog";
import { shapePath } from "../blob/geometry";
import { maskPath } from "../photo/Lens";
import { oneAtATime } from "../photo/perms";
import type { Spot } from "../space/layout";
import { showStatus } from "../space/StatusPill";
import { BG, EASE, INK, MUTED } from "../space/ui";
import { pickPictureSize, readPhoto } from "./photo";

/** Your blob's flight to the middle, plus a beat. */
const OPEN_AFTER_MS = 640;
const FADE = { duration: 420, easing: EASE };
const RING = 3;
/** A code the relay turned down isn't tried again for this long. */
const SKIP_MS = 4000;

type Props = {
  avatar: Avatar;
  /** Your blob's spot (root coordinates) while scanning. */
  spot: Spot | undefined;
  open: boolean;
  /** Resolves true when the friend was added (scanning stops). */
  onCode: (code: string) => Promise<boolean>;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function Scanner({ avatar, spot, open, onCode }: Props) {
  const [live, setLive] = useState(false);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [size, setSize] = useState<string | undefined>(undefined);
  const [found, setFound] = useState<string | null>(null);
  const cam = useRef<CameraView>(null);
  const onCodeRef = useRef(onCode);
  useEffect(() => {
    onCodeRef.current = onCode;
  }, [onCode]);

  const shown = useSharedValue(0);
  const seek = useSharedValue(0);
  const hit = useSharedValue(0);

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
      if (!p.granted) showStatus("Ping needs the camera to scan · you can type their code", 2600);
    })();
    const t = setTimeout(() => !gone && setLive(true), OPEN_AFTER_MS);
    seek.set(withRepeat(withTiming(1, { duration: 1800 }), -1, false));
    return () => {
      gone = true;
      clearTimeout(t);
      setLive(false);
      setReady(false);
      setFound(null);
      shown.set(0);
      hit.set(0);
    };
  }, [open, shown, seek, hit]);

  // The loop: still → read → (maybe) add. One at a time; stops when the lens closes or a friend is added.
  useEffect(() => {
    if (!open || !allowed || !ready) return;
    let gone = false;
    let skip: { code: string; until: number } | null = null;
    void (async () => {
      while (!gone) {
        const c = cam.current;
        if (!c) break;
        let code: string | null = null;
        try {
          const pic = await c.takePictureAsync({
            base64: true,
            quality: 0.6,
            shutterSound: false,
            // Android: hand over the sensor's JPEG as is (much faster). The code reads at any rotation.
            skipProcessing: Platform.OS === "android",
          });
          if (gone) break;
          code = pic?.base64 ? readPhoto(pic.base64) : null;
        } catch (e) {
          console.warn("scan still failed", e);
          await wait(500);
          continue;
        }
        if (!code || (skip && skip.code === code && Date.now() < skip.until)) {
          await wait(40);
          continue;
        }
        setFound(code);
        Vibration.vibrate(14);
        hit.set(withSequence(withTiming(1, { duration: 120 }), withTiming(0.6, { duration: 500, easing: EASE })));
        c.pausePreview().catch(() => {});
        const added = await onCodeRef.current(code);
        if (gone || added) break;
        skip = { code, until: Date.now() + SKIP_MS };
        setFound(null);
        hit.set(withTiming(0, FADE));
        c.resumePreview().catch(() => {});
      }
    })();
    return () => {
      gone = true;
    };
  }, [open, allowed, ready, hit]);

  const mask = useMemo(() => maskPath(avatar.shape), [avatar.shape]);
  const ring = useMemo(() => Skia.Path.MakeFromSVGString(shapePath(SHAPES[avatar.shape]))!, [avatar.shape]);
  // A soft sweep of dots round the edge while it looks: the code's own dot, circling.
  const seekAt = useDerivedValue(() => {
    const a = seek.value * Math.PI * 2;
    return vec(50 + 41 * Math.sin(a), 50 - 41 * Math.cos(a));
  });
  const seekOpacity = useDerivedValue(() => 0.85 * (1 - hit.value));
  const ringWidth = useDerivedValue(() => RING * (1 + 1.6 * hit.value));

  const coverStyle = useAnimatedStyle(() => ({ opacity: 1 - shown.value }));
  const hintStyle = useAnimatedStyle(() => ({ opacity: shown.value }));

  if (!spot || !live) return null;
  const side = spot.size;
  const left = spot.x - side / 2;
  const top = spot.y - side / 2;
  const k = side / 100;

  return (
    <>
      <View pointerEvents="none" style={[styles.lens, { left, top, width: side, height: side }]}>
        {allowed ? (
          <CameraView
            ref={cam}
            style={StyleSheet.absoluteFill}
            facing="back"
            animateShutter={false}
            pictureSize={size}
            onCameraReady={() => {
              shown.set(withTiming(1, FADE));
              cam.current
                ?.getAvailablePictureSizesAsync()
                .then((s) => setSize(pickPictureSize(s)))
                .catch(() => {})
                .finally(() => setReady(true));
            }}
            onMountError={(e) => {
              console.warn("camera failed", e);
              showStatus("couldn't open the camera");
            }}
          />
        ) : null}
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          <Group transform={[{ scale: k }]}>
            <Path path={mask} color={BG} />
            <Path path={ring} style="stroke" strokeWidth={ringWidth} color={avatar.color} />
            <Circle c={seekAt} r={2.6} color={avatar.color} opacity={seekOpacity} />
          </Group>
        </Canvas>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, coverStyle]}>
          <Blob avatar={avatar} size={side} />
        </Animated.View>
      </View>
      <Animated.View pointerEvents="none" style={[styles.hintRow, { top: top + side + 10, left: spot.x - 130 }, hintStyle]}>
        <Text style={[styles.hint, found && styles.found]} numberOfLines={1}>
          {allowed === false ? "no camera · type their code instead" : found ? `${found} · adding…` : "point me at a friend's Ping code"}
        </Text>
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create({
  lens: { position: "absolute", zIndex: 25 },
  hintRow: { position: "absolute", width: 260, alignItems: "center", zIndex: 25 },
  hint: { fontSize: 12.5, color: MUTED },
  found: { color: INK, fontWeight: "600", letterSpacing: 1 },
});
