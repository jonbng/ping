// The one screen (spec §5.2). Every state is a layout of the same blobs; nothing navigates.
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo } from "react";
import { BackHandler, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Avatar } from "../blob/catalog";
import { useStore, type Mode } from "../state/store";
import { FriendBlob } from "./FriendBlob";
import { layout, ME, type Spot } from "./layout";
import { MeCard } from "./MeCard";

export const BG = "#f6f5f2";
const INK = "#1d1e22";
const EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** Before you've made your blob: a small grey one with dot eyes. */
const PLACEHOLDER: Avatar = { color: "#c9c8c3", eyes: "dots", shape: "round" };
/** Modes that settle back into the field on back / tapping empty space. */
const AWAY: readonly Mode[] = ["focus", "me", "edit", "add"];

function toField() {
  useStore.setState({ mode: "field", focusedId: null });
}

function FadeIn({ visible, style, children }: { visible: boolean; style: object; children: React.ReactNode }) {
  const on = useSharedValue(0);
  useEffect(() => {
    on.value = withTiming(visible ? 1 : 0, { duration: 450, easing: EASE });
  }, [visible, on]);
  const a = useAnimatedStyle(() => ({ opacity: on.value, transform: [{ translateY: (1 - on.value) * 10 }] }));
  return (
    <Animated.View pointerEvents="none" style={[style, a]}>
      {children}
    </Animated.View>
  );
}

export function Space() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const me = useStore((s) => s.me);
  const friends = useStore((s) => s.friends);
  const order = useStore((s) => s.order);
  const mode = useStore((s) => s.mode);
  const focusedId = useStore((s) => s.focusedId);

  const area = { w: width, h: height - insets.top - insets.bottom };
  const sx = area.w / 320;
  const sy = area.h / 660;
  const base = 150 * sx; // largest any blob gets (you, in the "me" state)

  const spots = useMemo(
    () => layout(mode, order, focusedId, { w: area.w, h: area.h }),
    [mode, order, focusedId, area.w, area.h],
  );
  const at = (s: Spot | undefined): Spot | undefined => (s ? { ...s, y: s.y + insets.top } : undefined);
  const y = (designY: number) => insets.top + designY * sy;

  // Android back: focus / you / edit / add → field. On the field, the default (leave the app).
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        if (!AWAY.includes(useStore.getState().mode)) return false;
        toField();
        return true;
      });
      return () => sub.remove();
    }, []),
  );

  const onBackground = () => {
    if (AWAY.includes(mode)) toField();
  };
  const onMe = () => {
    if (mode === "field" || mode === "focus") useStore.setState({ mode: "me", focusedId: null });
  };
  const onFriend = (id: string) => {
    if (mode === "field" || mode === "focus" || mode === "me" || mode === "add") useStore.getState().focus(id);
  };

  const rowZ = (id: string) => {
    if (mode === "focus" && id === focusedId) return 15;
    if (mode === "field") return Math.max(1, 10 - order.indexOf(id));
    return 5;
  };

  const meSpot = at(spots[ME]);

  return (
    <View style={styles.root}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onBackground} accessible={false} />

      {friends.map((f, i) => (
        <FriendBlob
          key={f.id}
          avatar={f}
          name={f.name}
          showName={mode === "field"}
          spot={at(spots[f.id])}
          base={base}
          z={rowZ(f.id)}
          phase={-(i + 1) * 1.7}
          onPress={() => onFriend(f.id)}
        />
      ))}

      <FriendBlob
        avatar={me ?? PLACEHOLDER}
        spot={meSpot}
        base={base}
        z={20}
        phase={0}
        onPress={onMe}
        onLongPress={() => router.push("/debug")}
        delayLongPress={600}
      />

      <FadeIn
        visible={mode === "field" && friends.length === 0 && !!me}
        style={[styles.emptyHint, { top: (meSpot?.y ?? 0) + (meSpot?.size ?? 0) / 2 + 8 }]}
      >
        <Text style={styles.hintText}>tap yourself to add a friend</Text>
      </FadeIn>

      {/* Placeholder until Task 18 builds the name / make UI. */}
      <FadeIn visible={mode === "name" || mode === "make"} style={[styles.title, { top: y(340) }]}>
        <Text style={styles.titleText}>what do your friends call you?</Text>
      </FadeIn>

      <MeCard
        visible={mode === "me"}
        code={me?.code ?? ""}
        top={y(300)}
        onEdit={() => useStore.getState().setMode("edit")}
        onAdd={() => useStore.getState().setMode("add")}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: BG },
  emptyHint: { position: "absolute", right: 16, zIndex: 21 },
  hintText: { fontSize: 12.5, color: "#8d8e93" },
  title: { position: "absolute", left: 24, right: 24, alignItems: "center" },
  titleText: { fontSize: 17, fontWeight: "600", letterSpacing: -0.2, color: INK, textAlign: "center" },
});
