// A live stretch in the thread (live talk spec §5.4): one centered pill with both people's colors and its
// length. Short ones show the back-and-forth inline; long ones show the AI summary, and a tap expands the
// full transcript. "…" until the transcript is ready. There's no audio to replay.
import { memo, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { Stretch } from "../api/client";
import { lengthLabel, stretchBody, stretchMs, type StretchLine } from "../talk/live";
import { EASE, FAINT, INK, MUTED } from "./ui";

const ENTER = { duration: 400, easing: EASE };

type Props = {
  stretch: Stretch;
  meId: string | null;
  me: { color: string; name: string } | null;
  friend: { id: string; color: string; name: string };
};

/** Ticks once a second while the stretch is open (its running length). */
function useNow(open: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);
  return now;
}

function Lines({ lines, meId, friendName }: { lines: StretchLine[]; meId: string | null; friendName: string }) {
  return (
    <View style={styles.lines}>
      {lines.map((l, i) => (
        <Text key={i} style={styles.line}>
          <Text style={styles.who}>{l.speaker === meId ? "you" : friendName} </Text>
          {l.text}
        </Text>
      ))}
    </View>
  );
}

function LiveBubbleView({ stretch, meId, me, friend }: Props) {
  const now = useNow(stretch.status === "open");
  const [open, setOpen] = useState(false);
  const body = stretchBody(stretch);

  const enter = useSharedValue(0);
  useEffect(() => {
    enter.value = withTiming(1, ENTER);
  }, [enter]);
  const enterStyle = useAnimatedStyle(() => ({ opacity: enter.value, transform: [{ translateY: (1 - enter.value) * 10 }] }));

  const expandable = body.kind === "summary" && body.lines.length > 0;
  return (
    <Animated.View style={[styles.wrap, enterStyle]}>
      <Pressable
        // Always takes the tap, so it never falls through to the thread's background (which leaves focus).
        onPress={() => expandable && setOpen((o) => !o)}
        accessibilityRole={expandable ? "button" : undefined}
        accessibilityHint={expandable ? (open ? "shows the summary" : "shows the whole conversation") : undefined}
        style={styles.pill}
      >
        <View style={styles.head}>
          <View style={[styles.dot, { backgroundColor: friend.color }]} />
          <View style={[styles.dot, styles.dot2, { backgroundColor: me?.color ?? "#2b2c31" }]} />
          <Text style={styles.len}>{lengthLabel(stretchMs(stretch, now))}</Text>
        </View>
        {body.kind === "pending" ? <Text style={styles.text}>…</Text> : null}
        {body.kind === "empty" ? <Text style={styles.muted}>no transcript</Text> : null}
        {body.kind === "lines" ? <Lines lines={body.lines} meId={meId} friendName={friend.name} /> : null}
        {body.kind === "summary" ? (
          open ? (
            <Lines lines={body.lines} meId={meId} friendName={friend.name} />
          ) : (
            <Text style={styles.text}>{body.text}</Text>
          )
        ) : null}
      </Pressable>
    </Animated.View>
  );
}

export const LiveBubble = memo(LiveBubbleView);

const styles = StyleSheet.create({
  wrap: { alignSelf: "center", width: "88%" },
  pill: { paddingVertical: 11, paddingHorizontal: 15, borderRadius: 20, backgroundColor: "#efeeea" },
  head: { flexDirection: "row", alignItems: "center", marginBottom: 5 },
  // Two overlapping dots, the second ringed in the pill's color so they read as a pair.
  dot: { width: 12, height: 12, borderRadius: 6 },
  dot2: { marginLeft: -4, marginRight: 7, borderWidth: 2, borderColor: "#efeeea", width: 14, height: 14, borderRadius: 7 },
  len: { fontSize: 11, color: FAINT, fontVariant: ["tabular-nums"] },
  text: { fontSize: 15, lineHeight: 20, color: INK },
  muted: { fontSize: 15, lineHeight: 20, color: MUTED },
  lines: { gap: 3 },
  line: { fontSize: 15, lineHeight: 20, color: INK },
  who: { color: MUTED, fontWeight: "500" },
});
