// One message in the thread (spec §5.1, prototype `.pill`): a quiet rounded pill, theirs tinted with
// their color (deeper while unheard), mine neutral; the transcript (or "…" / "no transcript") and a small grey duration.
// Tap replays it; while it plays a faint fill sweeps left to right over the message's duration.
import { memo, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { MessageRow } from "../api/client";
import { useReplaying } from "../talk/replay";
import { Stamp } from "../photo/Stamp";
import { api } from "../state/session";
import { canReplay, durationLabel, isLive, isPhotoOnly, isUnheard, transcriptLabel } from "./threadData";
import { EASE, FAINT, INK } from "./ui";

export const MINE_BG = "#eae9e5";
/** Behind your own photo as it opens. */
const MINE_BLOOM = "#dcdbd6";
const ENTER = { duration: 400, easing: EASE };
const FILL_OUT = { duration: 300, easing: EASE };
const HEARD = { duration: 600, easing: EASE };

type Props = {
  row: MessageRow;
  meId: string | null;
  /** Their bubble's tint: lighten(friend color, 0.82). */
  tint: string;
  /** Their bubble while unheard: lighten(friend color, 0.6). */
  unheardTint: string;
  onPress: (row: MessageRow) => void;
};

/** Re-renders once a second while the message is live (its running duration). */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  return now;
}

function BubbleView({ row, meId, tint, unheardTint, onPress }: Props) {
  const mine = row.from === meId;
  const live = isLive(row);
  const now = useNow(live);
  const state = useReplaying(row.id);

  const enter = useSharedValue(0);
  useEffect(() => {
    enter.value = withTiming(1, ENTER);
  }, [enter]);
  const enterStyle = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: [{ translateY: (1 - enter.value) * 10 }],
  }));

  // Unheard → heard fades the deeper tint back to the normal one.
  const unheard = isUnheard(row, meId);
  const deep = useSharedValue(unheard ? 1 : 0);
  useEffect(() => {
    deep.value = withTiming(unheard ? 1 : 0, HEARD);
  }, [unheard, deep]);
  const bgStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(deep.value, [0, 1], [tint, unheardTint]),
  }));

  const fill = useSharedValue(0);
  const fillOn = useSharedValue(0);
  const playing = state === "playing";
  useEffect(() => {
    if (playing) {
      cancelAnimation(fill);
      fill.value = 0;
      fillOn.value = 1;
      fill.value = withTiming(1, { duration: Math.max(1, row.durationMs ?? 0), easing: Easing.linear });
    } else {
      fillOn.value = withTiming(0, FILL_OUT, (done) => {
        if (done) fill.value = 0;
      });
    }
  }, [playing, row.durationMs, fill, fillOn]);
  const fillStyle = useAnimatedStyle(() => ({ width: `${fill.value * 100}%`, opacity: fillOn.value }));

  // Photos design §3: the stamp sits on top; a photo on its own has no pill.
  const photoOnly = isPhotoOnly(row);
  const openPhoto = () => {
    // Seeing a photo on its own is hearing it; a voice message's photo develops when it's played.
    if (photoOnly && unheard) api.markHeard(row.id).catch((e) => console.warn("markHeard failed", e));
  };

  return (
    <Animated.View style={[styles.wrap, mine ? styles.mineWrap : styles.theirWrap, enterStyle]}>
      {row.photo ? (
        <Stamp
          msgId={row.id}
          undeveloped={unheard}
          frame={mine ? MINE_BG : tint}
          wash={unheardTint}
          color={mine ? MINE_BLOOM : unheardTint}
          onOpen={openPhoto}
        />
      ) : null}
      {photoOnly ? null : (
      <Pressable
        // Always enabled: a live bubble must still take the tap (else it reaches the thread's
        // background and leaves focus); it just does nothing until it can be replayed.
        onPress={() => {
          if (canReplay(row)) onPress(row);
        }}
        accessibilityRole="button"
        accessibilityHint={canReplay(row) ? "replays the message" : undefined}
        style={[styles.pill, mine ? { backgroundColor: MINE_BG } : null]}
      >
        {mine ? null : <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, bgStyle]} />}
        <Animated.View pointerEvents="none" style={[styles.fill, fillStyle]} />
        <Text style={styles.text}>{transcriptLabel(row)}</Text>
        <Text style={styles.dur}>{durationLabel(row, meId, now)}</Text>
      </Pressable>
      )}
    </Animated.View>
  );
}

export const Bubble = memo(BubbleView);

const styles = StyleSheet.create({
  wrap: { maxWidth: "80%" },
  mineWrap: { alignSelf: "flex-end", alignItems: "flex-end" },
  theirWrap: { alignSelf: "flex-start", alignItems: "flex-start" },
  pill: { paddingVertical: 9, paddingHorizontal: 15, borderRadius: 20, overflow: "hidden" },
  fill: { position: "absolute", left: 0, top: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.06)" },
  text: { fontSize: 15, lineHeight: 20, color: INK },
  dur: { fontSize: 11, color: FAINT, marginTop: 2, fontVariant: ["tabular-nums"] },
});
