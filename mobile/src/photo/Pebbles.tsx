// Photos as pebbles (photos design §2.2–2.7). Under the lens: the fresh shot and your 9 latest photos, drifting.
// Drag one and the lens settles back into your corner (mode → field) while the pebble follows your finger.
// Resting it on a friend for a moment talks to them, like holding their blob; letting go sends it (with what
// you said, or on its own if you dropped it straight on them). Let go anywhere else and it floats back.
import * as Media from "expo-media-library/legacy";
import { Image } from "expo-image";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, Vibration, View, type GestureResponderEvent } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { ME, type Layout, type Spot } from "../space/layout";
import { useStore } from "../state/store";
import { HOLD_MS, startPhotoTalk } from "../talk/useTalk";
import { squeezeFor } from "../talk/values";
import { oneAtATime } from "./perms";
import { sendPhoto } from "./send";
import { usePhoto, type Source } from "./state";

const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const MOVE = { duration: 520, easing: EASE };
const FADE = { duration: 320, easing: EASE };
const GULP = { duration: 260, easing: Easing.in(Easing.cubic) };
/** A finger that moves this far has picked the pebble up. */
const PICK_PX = 6;
/** Rest on a friend this long and you're talking to them (a little longer than holding their blob). */
const DWELL_MS = HOLD_MS + 170;
const GALLERY = 9;

/** Design-space homes (320 × 660): the shot just under the lens, the gallery in two loose rows. */
const SHOT_HOME = { x: 160, y: 404, size: 82 };
const GALLERY_HOMES: readonly { x: number; y: number }[] = [
  { x: 46, y: 488 }, { x: 103, y: 480 }, { x: 160, y: 491 }, { x: 217, y: 482 }, { x: 274, y: 489 },
  { x: 74, y: 553 }, { x: 131, y: 560 }, { x: 189, y: 551 }, { x: 246, y: 559 },
];
const GALLERY_SIZE = 50;
/** A little tilt each, so they read as things lying about, not a grid. */
const TILT = [-7, 4, -3, 8, -5, 6, -8, 3, -4];

type Home = Spot & { rot: number };
type Drop = { kind: "home" } | { kind: "gulp"; x: number; y: number };

type Props = {
  /** The lens is open: the pebbles are out. */
  open: boolean;
  /** Design (320 × 660) → root coordinates. */
  place: (x: number, y: number, size: number) => Spot;
  /** Where every blob is now (root coordinates). */
  spots: Layout;
};

export function Pebbles({ open, place, spots }: Props) {
  const shot = usePhoto((s) => s.shot);
  const [gallery, setGallery] = useState<Source[]>([]);
  const [carried, setCarried] = useState<string | null>(null);
  const spotsNow = useRef(spots);
  useEffect(() => {
    spotsNow.current = spots;
  }, [spots]);

  // Each time the lens opens: your latest photos (asked for once, after the camera).
  useEffect(() => {
    if (!open) return;
    let gone = false;
    void (async () => {
      try {
        const p = await oneAtATime(async () => {
          const have = await Media.getPermissionsAsync(false, ["photo"]);
          return !have.granted && have.canAskAgain ? Media.requestPermissionsAsync(false, ["photo"]) : have;
        });
        if (!p.granted || gone) return;
        const page = await Media.getAssetsAsync({
          first: GALLERY,
          mediaType: Media.MediaType.photo,
          sortBy: [[Media.SortBy.creationTime, false]],
        });
        if (!gone) setGallery(page.assets.map((a) => ({ id: a.id, uri: a.uri, w: a.width, h: a.height })));
      } catch (e) {
        console.warn("gallery failed", e);
      }
    })();
    return () => {
      gone = true;
    };
  }, [open]);

  // ---- carrying (one at a time) ----
  const carry = useRef<{
    src: Source;
    hover: string | null;
    timer: ReturnType<typeof setTimeout> | null;
    prepared: boolean;
    talk: { to: string; stop(): Promise<string | null> } | null;
  } | null>(null);

  const friendAt = (x: number, y: number): string | null => {
    let best: string | null = null;
    let bestD = Infinity;
    for (const [id, s] of Object.entries(spotsNow.current)) {
      if (id === ME) continue;
      const d = Math.hypot(x - s.x, y - s.y);
      if (d < Math.max(s.size * 0.6, 34) && d < bestD) {
        best = id;
        bestD = d;
      }
    }
    return best;
  };

  const leaveHover = () => {
    const c = carry.current;
    if (!c?.hover) return;
    if (c.timer) clearTimeout(c.timer);
    c.timer = null;
    if (!c.talk) squeezeFor(c.hover).set(withTiming(0, FADE));
    if (c.prepared && !c.talk) Walkie.cancelPrepare().catch(() => {});
    c.prepared = false;
    c.hover = null;
  };

  const onStart = (src: Source) => {
    carry.current = { src, hover: null, timer: null, prepared: false, talk: null };
    setCarried(src.id);
    // The lens settles back into your corner; the field comes back to give it to someone.
    useStore.setState({ mode: "field", focusedId: null });
  };

  const onMove = (x: number, y: number) => {
    const c = carry.current;
    if (!c || c.talk) return; // talking: the photo is theirs, wherever the finger goes
    const hit = friendAt(x, y);
    if (hit === c.hover) return;
    leaveHover();
    if (!hit) return;
    c.hover = hit;
    squeezeFor(hit).set(withTiming(0.7, FADE));
    Vibration.vibrate(8);
    c.prepared = true;
    Walkie.prepareTransmitting().catch(() => {});
    c.timer = setTimeout(() => {
      c.timer = null;
      if (carry.current !== c || c.hover !== hit) return;
      const talk = startPhotoTalk(hit);
      if (talk) c.talk = { to: hit, stop: talk.stop };
    }, DWELL_MS);
  };

  const onEnd = (): Drop => {
    const c = carry.current;
    carry.current = null;
    setCarried(null);
    if (!c) return { kind: "home" };
    const to = c.talk?.to ?? c.hover;
    if (c.timer) clearTimeout(c.timer);
    if (!c.talk && c.prepared && !to) Walkie.cancelPrepare().catch(() => {});
    if (!to) {
      useStore.setState({ mode: "lens", focusedId: null });
      return { kind: "home" };
    }
    // Dropped straight on them: the mic was only warmed.
    if (!c.talk && c.prepared) Walkie.cancelPrepare().catch(() => {});
    // They gulp it.
    const sq = squeezeFor(to);
    sq.set(withSequence(withTiming(1, { duration: 140 }), withDelay(60, withSpring(0, { damping: 7, stiffness: 220 }))));
    Vibration.vibrate(18);
    const src = c.src;
    const talk = c.talk;
    void (talk ? talk.stop() : Promise.resolve(null)).then((msgId) => sendPhoto(src, to, msgId));
    if (src.id === usePhoto.getState().shot?.id) setTimeout(() => usePhoto.getState().setShot(null), GULP.duration + 40);
    const s = spotsNow.current[to];
    return s ? { kind: "gulp", x: s.x, y: s.y } : { kind: "home" };
  };

  const items: { src: Source; home: Home }[] = [];
  if (shot) {
    const h = place(SHOT_HOME.x, SHOT_HOME.y, SHOT_HOME.size);
    items.push({ src: shot, home: { ...h, rot: -3 } });
  }
  gallery.forEach((src, i) => {
    const g = GALLERY_HOMES[i];
    if (!g) return;
    items.push({ src, home: { ...place(g.x, g.y, GALLERY_SIZE), rot: TILT[i] ?? 0 } });
  });

  return (
    <>
      {items.map(({ src, home }, i) => (
        <Pebble
          key={src.id}
          src={src}
          home={home}
          index={i}
          visible={open || carried === src.id}
          carried={carried === src.id}
          fresh={src.id === shot?.id}
          onStart={onStart}
          onMove={onMove}
          onEnd={onEnd}
        />
      ))}
    </>
  );
}

/** Rounder on some corners than others: a pebble, not a tile. Varies by index. */
function radii(size: number, i: number) {
  const r = [0.5, 0.4, 0.47, 0.36, 0.44].map((k) => k * size);
  const at = (j: number) => r[(i + j) % r.length];
  return { borderTopLeftRadius: at(0), borderTopRightRadius: at(1), borderBottomRightRadius: at(2), borderBottomLeftRadius: at(3) };
}

function Pebble(p: {
  src: Source;
  home: Home;
  index: number;
  visible: boolean;
  carried: boolean;
  /** A fresh shot: pops out of the lens. */
  fresh: boolean;
  onStart: (src: Source) => void;
  onMove: (x: number, y: number) => void;
  onEnd: () => Drop;
}) {
  const { home } = p;
  const x = useSharedValue(home.x);
  const y = useSharedValue(p.fresh ? home.y - home.size * 0.9 : home.y);
  const scale = useSharedValue(p.fresh ? 0.3 : 0.6);
  const opacity = useSharedValue(0);
  const tilt = useSharedValue(home.rot);
  const bob = useSharedValue(0);
  /** 1 while it's under your finger: no drifting then. */
  const held = useSharedValue(0);
  const drag = useRef<{ ox: number; oy: number; sx: number; sy: number; moved: boolean } | null>(null);
  const gulping = useRef(false);
  const now = useRef({ home, visible: p.visible });
  useEffect(() => {
    now.current = { home, visible: p.visible };
  }, [home, p.visible]);

  const settle = () => {
    const { home: h, visible } = now.current;
    x.set(withTiming(h.x, MOVE));
    y.set(withSpring(h.y, { damping: 12, stiffness: 140 }));
    scale.set(withSpring(visible ? 1 : 0.6, { damping: 11, stiffness: 180 }));
    opacity.set(withTiming(visible ? 1 : 0, FADE));
    tilt.set(withTiming(h.rot, MOVE));
  };

  useEffect(() => {
    if (drag.current || gulping.current) return;
    settle();
  }, [home.x, home.y, home.size, p.visible]); // eslint-disable-line react-hooks/exhaustive-deps

  // Drift: each its own slow bob.
  useEffect(() => {
    const d = 1700 + (p.index % 5) * 230;
    bob.set(withRepeat(withSequence(withTiming(-2.5, { duration: d }), withTiming(2.5, { duration: d })), -1, true));
  }, [bob, p.index]);

  const style = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [
      { translateX: x.value - home.size / 2 },
      { translateY: y.value - home.size / 2 + bob.value * (1 - held.value) },
      { scale: scale.value },
      { rotate: `${tilt.value}deg` },
    ],
  }));

  const grant = (e: GestureResponderEvent) => {
    const { pageX, pageY } = e.nativeEvent;
    drag.current = { ox: pageX - x.get(), oy: pageY - y.get(), sx: pageX, sy: pageY, moved: false };
    held.set(1);
    scale.set(withTiming(1.12, { duration: 120 }));
  };
  const move = (e: GestureResponderEvent) => {
    const d = drag.current;
    if (!d) return;
    const { pageX, pageY } = e.nativeEvent;
    if (!d.moved) {
      if (Math.hypot(pageX - d.sx, pageY - d.sy) < PICK_PX) return;
      d.moved = true;
      tilt.set(withTiming(0, { duration: 200 }));
      scale.set(withSpring(1.3, { damping: 12, stiffness: 200 }));
      p.onStart(p.src);
    }
    x.set(pageX - d.ox);
    y.set(pageY - d.oy);
    p.onMove(pageX, pageY);
  };
  const release = () => {
    const d = drag.current;
    drag.current = null;
    held.set(0);
    if (!d?.moved) return settle();
    const r = p.onEnd();
    if (r.kind === "home") return settle();
    gulping.current = true;
    x.set(withTiming(r.x, GULP));
    y.set(withTiming(r.y, GULP));
    scale.set(withTiming(0.1, GULP));
    opacity.set(withTiming(0, GULP));
    // A gallery photo is still yours: it drifts back in a moment later (if the lens is open again).
    setTimeout(() => {
      gulping.current = false;
      const h = now.current.home;
      x.set(h.x);
      y.set(h.y);
      scale.set(0.6);
      settle();
    }, GULP.duration + 500);
  };

  return (
    <Animated.View
      pointerEvents={p.visible ? "auto" : "none"}
      style={[styles.pebble, { width: home.size, height: home.size, zIndex: p.carried ? 40 : 26 }, radii(home.size, p.index), style]}
      accessible
      accessibilityRole="image"
      accessibilityLabel={p.fresh ? "your photo: drag it onto a friend" : "a recent photo: drag it onto a friend"}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={grant}
      onResponderMove={move}
      onResponderRelease={release}
      onResponderTerminate={release}
    >
      <View style={[StyleSheet.absoluteFill, radii(home.size, p.index), styles.clip]}>
        <Image source={{ uri: p.src.uri }} style={StyleSheet.absoluteFill} contentFit="cover" recyclingKey={p.src.id} transition={180} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pebble: {
    position: "absolute",
    left: 0,
    top: 0,
    backgroundColor: "#ffffff",
    padding: 2.5,
    elevation: 3,
    shadowColor: "#000",
    shadowOpacity: 0.12,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  clip: { overflow: "hidden", margin: 2.5 },
});
