// Playback safety onboarding (spec §6.6): three short steps in the same space, under your blob.
//   1. "are you home right now?" → location (while in use) + nearby devices; yes → markHomeHere()
//   2. careful ↔ bold → setBold()
//   3. "here's what a knock sounds like" → playSampleKnock(), then setSafetyOnboarded(true)
// Bedtime isn't asked: the native side learns it from the phone's nights (SleepLearner.kt).
// A denial or a failure never stops the steps: Talkie then just plays more quietly.
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { Reveal } from "./Reveal";
import { requestSafetyPermissions } from "./safetyPermissions";
import { showStatus } from "./StatusPill";
import { Button } from "./controls";
import { EASE, INK, MUTED, SOFT, type } from "./ui";

const STEPS = 3;

type Props = { visible: boolean; titleTop: number; formTop: number; onDone: () => void };

export function SafetySteps({ visible, titleTop, formTop, onDone }: Props) {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [bold, setBoldState] = useState(false);

  // Start from what's saved (an existing install may already have settings).
  useEffect(() => {
    if (!visible) return;
    Walkie.getSafety()
      .then((s) => setBoldState(s.bold))
      .catch((e) => console.warn("getSafety failed", e));
  }, [visible]);

  // The knock plays by itself when its step comes up.
  useEffect(() => {
    if (visible && step === 2) Walkie.playSampleSound().catch((e) => console.warn("sample knock failed", e));
  }, [visible, step]);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const onHome = (yes: boolean) =>
    run(async () => {
      const g = await requestSafetyPermissions();
      // Finding home can take a while (a location fix): it finishes in the background with a pill.
      if (yes && g.location) {
        Walkie.markHomeHere()
          .catch((e) => {
            console.warn("markHomeHere failed", e);
            return false;
          })
          .then((ok) => showStatus(ok ? "home saved" : "couldn't tell where you are · set it later from you", 2400));
      }
      setStep(1);
    });
  const onBold = () =>
    run(async () => {
      try {
        await Walkie.setBold(bold);
      } catch (e) {
        console.warn("setBold failed", e);
      }
      setStep(2);
    });
  const onFinish = () =>
    run(async () => {
      try {
        await Walkie.setSafetyOnboarded(true);
      } catch (e) {
        console.warn("setSafetyOnboarded failed", e);
      }
      onDone();
    });

  const shown = (i: number) => visible && step === i;

  return (
    <>
      {/* 1 */}
      <Step visible={shown(0)} titleTop={titleTop} formTop={formTop} title="are you home right now?"
        sub="talkie plays out loud at home and stays quieter when it isn't sure">
        <View style={styles.row}>
          <Go label="no" light busy={busy} onPress={() => onHome(false)} />
          <Go label="yes" busy={busy} onPress={() => onHome(true)} />
        </View>
      </Step>

      {/* 2 */}
      <Step visible={shown(1)} titleTop={titleTop} formTop={formTop} title="how careful should talkie be?"
        sub={bold ? "plays out loud more often, buzzes when it isn't sure" : "plays out loud only when it's sure it's OK"}>
        <CarefulBold bold={bold} onChange={setBoldState} />
        <View style={styles.gapTop}>
          <Go label="next" busy={busy} onPress={onBold} />
        </View>
      </Step>

      {/* 3 */}
      <Step visible={shown(2)} titleTop={titleTop} formTop={formTop} title="here's what a knock sounds like"
        sub="you'll hear it when a message waits for later">
        <View style={styles.row}>
          <Go label="again" light busy={busy}
            onPress={() => void Walkie.playSampleSound().catch((e) => console.warn("sample knock failed", e))} />
          <Go label="done" busy={busy} onPress={onFinish} />
        </View>
      </Step>

      <Reveal visible={visible} style={[styles.dots, { top: formTop + 190 }]}>
        <View style={styles.row}>
          {Array.from({ length: STEPS }, (_, i) => (
            <Dot key={i} on={i === step} done={i < step} />
          ))}
        </View>
      </Reveal>
    </>
  );
}

function Step(p: { visible: boolean; titleTop: number; formTop: number; title: string; sub?: string; children: React.ReactNode }) {
  return (
    <>
      <Reveal visible={p.visible} style={[styles.title, { top: p.titleTop }]}>
        <Text style={type.title}>{p.title}</Text>
        {p.sub ? <Text style={[type.sub, styles.sub]}>{p.sub}</Text> : null}
      </Reveal>
      <Reveal visible={p.visible} delay={80} style={[styles.form, { top: p.formTop }]}>
        {p.children}
      </Reveal>
    </>
  );
}

function Go({ label, onPress, busy, light }: { label: string; onPress: () => void; busy?: boolean; light?: boolean }) {
  return <Button label={label} onPress={onPress} light={light} disabled={busy} />;
}

/** Progress: the current step is a short ink pill, done steps ink dots, the rest light dots. */
function Dot({ on, done }: { on: boolean; done: boolean }) {
  const w = useSharedValue(on ? 1 : 0);
  const d = useSharedValue(done || on ? 1 : 0);
  useEffect(() => {
    w.value = withTiming(on ? 1 : 0, { duration: 450, easing: EASE });
    d.value = withTiming(done || on ? 1 : 0, { duration: 450, easing: EASE });
  }, [on, done, w, d]);
  const a = useAnimatedStyle(() => ({ width: 6 + w.value * 12, opacity: 0.25 + d.value * 0.75 }));
  return <Animated.View style={[styles.dot, a]} />;
}

const SEG_W = 104;
const PAD = 4;
const OPTIONS = ["careful", "bold"] as const;

/** Careful | bold: a segmented pill (input height, fully round) with an ink thumb that slides to the pick. */
function CarefulBold({ bold, onChange }: { bold: boolean; onChange: (b: boolean) => void }) {
  const x = useSharedValue(bold ? 1 : 0);
  useEffect(() => {
    x.value = withTiming(bold ? 1 : 0, { duration: 260, easing: EASE });
  }, [bold, x]);
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: x.value * SEG_W }] }));

  return (
    <View style={styles.seg} accessibilityRole="radiogroup" accessibilityLabel="how careful">
      <Animated.View pointerEvents="none" style={[styles.thumb, thumb]} />
      {OPTIONS.map((o) => {
        const on = (o === "bold") === bold;
        return (
          <Pressable key={o} style={styles.segItem} onPress={() => onChange(o === "bold")}
            accessibilityRole="radio" accessibilityLabel={o} accessibilityState={{ checked: on }}>
            <Text style={[styles.segText, on && styles.segTextOn]}>{o}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { position: "absolute", left: 28, right: 28, alignItems: "center", zIndex: 25 },
  sub: { marginTop: 8, maxWidth: 280 },
  form: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  row: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8 },
  gapTop: { marginTop: 18 },
  seg: { flexDirection: "row", height: 48, padding: PAD, borderRadius: 99, backgroundColor: SOFT },
  thumb: { position: "absolute", top: PAD, left: PAD, width: SEG_W, height: 48 - PAD * 2, borderRadius: 99, backgroundColor: INK },
  segItem: { width: SEG_W, alignItems: "center", justifyContent: "center" },
  segText: { fontSize: 15, fontWeight: "500", color: MUTED },
  segTextOn: { color: "#ffffff" },
  dots: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  dot: { height: 6, borderRadius: 3, backgroundColor: INK },
});
