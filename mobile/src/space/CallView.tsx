// The call (live talk, "sit next to them"): you two side by side, the live transcript under you, and a
// quiet line at the bottom. When you're both locked in you touch, joined by a short liquid neck (her color
// into yours) under the blobs. The blobs themselves are drawn by Space; this draws everything around them.
import { Canvas, LinearGradient, Path, Skia, vec } from "@shopify/react-native-skia";
import { memo, useEffect, useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useDerivedValue, useSharedValue, withTiming } from "react-native-reanimated";
import type { Friend } from "../api/client";
import { mergeThread } from "./threadData";
import type { CallWho, Spot } from "./layout";
import { api } from "../state/session";
import { useStore } from "../state/store";
import { callLines, openStretch, type CallLine } from "../talk/call";

const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const FADE = { duration: 500, easing: EASE };
const NO_LINES: CallLine[] = [];

type Props = {
  friend: Friend | undefined;
  meId: string | null;
  meColor: string;
  visible: boolean;
  /** Who is locked in: both (you touch, joined), only you, or only them (you're invited). */
  who: CallWho;
  friendSpot: Spot | undefined;
  meSpot: Spot | undefined;
  /** Transcript band, root coordinates. */
  top: number;
  bottom: number;
  /** When the call began: held messages from before it aren't part of it. */
  since: number;
};

/** On entering a call: the newest messages and stretches, so held talk and the open stretch show at once. */
async function load(friendId: string) {
  try {
    const [rows, stretches] = await Promise.all([api.messages(friendId), api.live(friendId)]);
    const s = useStore.getState();
    s.setThread(friendId, mergeThread(s.threads[friendId] ?? [], rows));
    s.setStretches(friendId, stretches);
  } catch (e) {
    console.warn("call history fetch failed", e);
  }
}

export function CallView(p: Props) {
  const id = p.friend?.id ?? null;
  useEffect(() => {
    if (p.visible && id) void load(id);
  }, [p.visible, id]);

  const stretches = useStore((s) => (id ? s.stretches[id] : undefined));
  const rows = useStore((s) => (id ? s.threads[id] : undefined));
  const lines = useMemo(
    () => (id ? callLines(openStretch(stretches), rows ?? [], p.since) : NO_LINES),
    [id, stretches, rows, p.since],
  );

  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(p.visible ? 1 : 0, FADE);
  }, [p.visible, on]);
  const fade = useAnimatedStyle(() => ({ opacity: on.value }));

  const name = p.friend?.name ?? "";
  const hint =
    p.who === "both"
      ? "you're both on · tap yourself to hang up"
      : p.who === "me"
        ? `${name} talks by holding · tap yourself to hang up`
        : `${name} is on · tap yourself to join`;

  return (
    <>
      <Join visible={p.visible && p.who === "both"} a={p.friendSpot} b={p.meSpot} from={p.friend?.color ?? "#c9b39a"} to={p.meColor} />
      <Animated.View pointerEvents="none" style={[styles.band, { top: p.top, height: p.bottom - p.top }, fade]}>
        <View style={styles.lines} accessibilityLiveRegion="polite">
          {lines.map((l, i) => (
            <Line key={l.id} line={l} mine={l.speaker === p.meId} age={lines.length - 1 - i} name={name} />
          ))}
        </View>
      </Animated.View>
      <Animated.View pointerEvents="none" style={[styles.hint, { top: p.bottom + 12 }, fade]}>
        <Text style={styles.hintText}>{hint}</Text>
      </Animated.View>
    </>
  );
}

/** One line: theirs on the left, yours on the right and softer. Older lines fade toward the top. */
const Line = memo(function Line({ line, mine, age, name }: { line: CallLine; mine: boolean; age: number; name: string }) {
  const enter = useSharedValue(0);
  useEffect(() => {
    enter.value = withTiming(1, { duration: 300, easing: EASE });
  }, [enter]);
  const older = Math.max(0.25, 1 - age * 0.16);
  const style = useAnimatedStyle(() => ({ opacity: enter.value * older, transform: [{ translateY: (1 - enter.value) * 8 }] }));
  return (
    <Animated.View style={[styles.lineWrap, mine ? styles.mine : styles.theirs, style]}>
      <Text
        style={[styles.line, mine && styles.mineText]}
        accessibilityLabel={`${mine ? "you" : name}: ${line.text}`}
      >
        {line.text}
      </Text>
    </Animated.View>
  );
});

/**
 * The liquid neck between you when you're both locked in: from just inside her edge to just inside yours,
 * pinched in the middle, her color fading into yours. Drawn under both blobs.
 */
function Join({ visible, a, b, from, to }: { visible: boolean; a: Spot | undefined; b: Spot | undefined; from: string; to: string }) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, FADE);
  }, [visible, on]);
  const box = a && b ? { left: a.x, top: Math.min(a.y, b.y) - 40, width: Math.max(1, b.x - a.x), height: 80 } : null;
  const path = useDerivedValue(() => {
    const empty = Skia.Path.MakeFromSVGString("M0 0Z")!;
    if (!a || !b || !box) return empty;
    const ax = a.size * 0.28;
    const bx = box.width - b.size * 0.28;
    const cy = (a.y + b.y) / 2 + 4 - box.top;
    const h = 30 * on.value;
    if (h < 0.5 || bx <= ax) return empty;
    const mx = (ax + bx) / 2;
    const pinch = h * 0.62;
    const d =
      `M${ax} ${cy - h / 2} Q${mx} ${cy - pinch / 2} ${bx} ${cy - h / 2} L${bx} ${cy + h / 2} ` +
      `Q${mx} ${cy + pinch / 2} ${ax} ${cy + h / 2} Z`;
    return Skia.Path.MakeFromSVGString(d) ?? empty;
  }, [a?.x, a?.y, a?.size, b?.x, b?.y, b?.size]);
  if (!box) return null;
  return (
    <Canvas pointerEvents="none" style={[styles.join, box]}>
      <Path path={path}>
        <LinearGradient start={vec(0, 0)} end={vec(box.width, 0)} colors={[from, to]} />
      </Path>
    </Canvas>
  );
}

const styles = StyleSheet.create({
  band: { position: "absolute", left: 22, right: 22, zIndex: 12, overflow: "hidden" },
  lines: { flex: 1, justifyContent: "flex-end", gap: 12 },
  lineWrap: { maxWidth: "86%" },
  theirs: { alignSelf: "flex-start" },
  mine: { alignSelf: "flex-end" },
  line: { fontSize: 17, lineHeight: 23, color: "#1d1e22" },
  mineText: { color: "#55565b", textAlign: "right" },
  hint: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 12 },
  hintText: { fontSize: 12.5, color: "#9a9b9f" },
  join: { position: "absolute", zIndex: 4 },
});
