// The focused friend's history (spec §5.2 state 5): bubbles under their blob, newest at the bottom,
// scrolling up for older ones. An inverted list: the newest page loads on every focus (merged with
// what's there, so live "…" rows stay), older pages load at the top with before = oldest startedAt.
import { useCallback, useEffect, useMemo } from "react";
import { AppState, FlatList, Pressable, StyleSheet, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { Friend, MessageRow } from "../api/client";
import { lighten } from "../blob/geometry";
import { api } from "../state/session";
import { useStore } from "../state/store";
import { currentReplay, replay, stopReplay } from "../talk/replay";
import { showVoiceLevel } from "../talk/useTalk";
import { Bubble } from "./Bubble";
import { createThreadLoader, justEnded, sortThread } from "./threadData";

const FADE = { duration: 450, easing: Easing.bezier(0.22, 1, 0.36, 1) };
const EMPTY: MessageRow[] = [];

const loader = createThreadLoader({
  fetch: (friendId, before) => api.messages(friendId, before),
  get: (id) => useStore.getState().threads[id],
  set: (id, rows) => useStore.getState().setThread(id, rows),
  onError: (e) => console.warn("history fetch failed", e),
});

type Props = {
  friend: Friend;
  visible: boolean;
  /** Screen px: top edge and height of the band. */
  top: number;
  height: number;
  /** A tap on empty space in the thread settles back to the field. */
  onBackground: () => void;
};

export function Thread({ friend, visible, top, height, onBackground }: Props) {
  const id = friend.id;
  const meId = useStore((s) => s.me?.id ?? null);
  const rows = useStore((s) => s.threads[id] ?? EMPTY);
  const data = useMemo(() => sortThread(rows), [rows]);
  const tint = lighten(friend.color, 0.82);

  // Newest page on focus, and again when the app comes back (/events was closed meanwhile).
  useEffect(() => {
    if (!visible) return;
    void loader.loadLatest(id);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void loader.loadLatest(id);
    });
    // An `ended` event has no levels envelope: refetch so the new row replays with a wobble.
    const unsub = useStore.subscribe((s, prev) => {
      const next = s.threads[id];
      if (next && next !== prev.threads[id] && justEnded(prev.threads[id], next)) void loader.loadLatest(id);
    });
    return () => {
      sub.remove();
      unsub();
    };
  }, [id, visible]);

  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, FADE);
  }, [visible, on]);
  const fade = useAnimatedStyle(() => ({ opacity: on.value }));

  const onBubble = useCallback(
    (row: MessageRow) => {
      if (currentReplay() === row.id) {
        stopReplay();
        return;
      }
      // Either direction wobbles their blob, as live (the voice "between you").
      replay(row, (v) => showVoiceLevel(id, v));
    },
    [id],
  );

  return (
    <Animated.View
      pointerEvents={visible ? "auto" : "none"}
      style={[styles.root, { top, height }, fade]}
    >
      {/* Taps the list doesn't take (empty space between / above bubbles) reach this; drags scroll. */}
      <Pressable style={styles.list} onPress={onBackground} accessible={false}>
        <FlatList
          inverted
          data={data}
          keyExtractor={keyOf}
          renderItem={({ item }) => <Bubble row={item} meId={meId} tint={tint} onPress={onBubble} />}
          ItemSeparatorComponent={Gap}
          onEndReached={() => void loader.loadOlder(id)}
          onEndReachedThreshold={0.5}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.content}
          style={styles.list}
        />
      </Pressable>
    </Animated.View>
  );
}

const keyOf = (r: MessageRow) => r.id;
const Gap = () => <View style={styles.gap} />;

const styles = StyleSheet.create({
  root: { position: "absolute", left: 16, right: 16, zIndex: 12 },
  list: { flex: 1 },
  content: { flexGrow: 1 },
  gap: { height: 6 },
});
