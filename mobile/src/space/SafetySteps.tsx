// Playback safety onboarding (spec §6.6): five short steps in the same space, under your blob.
//   1. "talkie decides when it's OK to play out loud" → location, "Allow all the time", nearby devices
//   2. "are you home right now?" → markHomeHere()
//   3. "when do you usually sleep?" → setSleep()
//   4. careful ↔ bold → setBold()
//   5. "here's what a knock sounds like" → playSampleKnock(), then setSafetyOnboarded(true)
// A denial or a failure never stops the steps: Talkie then just plays more quietly.
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import type { SleepWindows } from "../../modules/expo-walkie-service/src";
import { Reveal } from "./Reveal";
import { fmtTime, stepTime } from "./safety";
import { requestSafetyPermissions } from "./safetyPermissions";
import { showStatus } from "./StatusPill";
import { Button, Tap } from "./controls";
import { EASE, FAINT, INK, MUTED, SOFT, SOFT_ON, type } from "./ui";

/** Global Constraints: 23:30–07:30 on weeknights, 01:00–10:00 on weekends. */
const DEFAULT_SLEEP: SleepWindows = {
  weeknight: { start: 23 * 60 + 30, end: 7 * 60 + 30 },
  weekend: { start: 60, end: 10 * 60 },
};
const STEPS = 5;

type Props = { visible: boolean; titleTop: number; formTop: number; onDone: () => void };

export function SafetySteps({ visible, titleTop, formTop, onDone }: Props) {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [canLocate, setCanLocate] = useState(true);
  const [sleep, setSleepState] = useState<SleepWindows>(DEFAULT_SLEEP);
  const [bold, setBoldState] = useState(false);

  // Start from what's saved (an existing install may already have settings).
  useEffect(() => {
    if (!visible) return;
    Walkie.getSafety()
      .then((s) => {
        setSleepState(s.sleep);
        setBoldState(s.bold);
      })
      .catch((e) => console.warn("getSafety failed", e));
  }, [visible]);

  // The knock plays by itself when its step comes up.
  useEffect(() => {
    if (visible && step === 4) Walkie.playSampleKnock().catch((e) => console.warn("sample knock failed", e));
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
  // Without a location grant there's no home to mark: skip that step.
  const next = (after = step, located = canLocate) => setStep(after === 0 && !located ? 2 : after + 1);

  const onAllow = () =>
    run(async () => {
      const g = await requestSafetyPermissions();
      setCanLocate(g.location);
      next(0, g.location);
    });
  const onHome = (yes: boolean) =>
    run(async () => {
      if (yes) {
        let ok = false;
        try {
          ok = await Walkie.markHomeHere();
        } catch (e) {
          console.warn("markHomeHere failed", e);
        }
        showStatus(ok ? "home saved" : "couldn't tell where you are · I'll ask another time", 2400);
      }
      next(1);
    });
  const onSleep = () =>
    run(async () => {
      try {
        await Walkie.setSleep(sleep);
      } catch (e) {
        console.warn("setSleep failed", e);
      }
      next(2);
    });
  const onBold = () =>
    run(async () => {
      try {
        await Walkie.setBold(bold);
      } catch (e) {
        console.warn("setBold failed", e);
      }
      next(3);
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

  const stepTimeOf = (which: keyof SleepWindows, end: "start" | "end", dir: 1 | -1) =>
    setSleepState((s) => ({ ...s, [which]: { ...s[which], [end]: stepTime(s[which][end], dir) } }));

  const shown = (i: number) => visible && step === i;

  return (
    <>
      {/* 1 */}
      <Step visible={shown(0)} titleTop={titleTop} formTop={formTop} title="talkie decides when it's OK to play out loud"
        sub="for that it needs your location and nearby devices">
        <Go label="ok" busy={busy} onPress={onAllow} />
      </Step>

      {/* 2 */}
      <Step visible={shown(1)} titleTop={titleTop} formTop={formTop} title="are you home right now?">
        <View style={styles.row}>
          <Go label="no" light busy={busy} onPress={() => onHome(false)} />
          <Go label="yes" busy={busy} onPress={() => onHome(true)} />
        </View>
      </Step>

      {/* 3 */}
      <Step visible={shown(2)} titleTop={titleTop} formTop={formTop} title="when do you usually sleep?">
        {(["weeknight", "weekend"] as const).map((w) => (
          <View key={w} style={styles.sleepRow}>
            <Text style={styles.sleepLabel}>{w === "weeknight" ? "weeknights" : "weekends"}</Text>
            <TimeStepper value={sleep[w].start} onStep={(d) => stepTimeOf(w, "start", d)} label={`${w} sleep start`} />
            <Text style={styles.dash}>–</Text>
            <TimeStepper value={sleep[w].end} onStep={(d) => stepTimeOf(w, "end", d)} label={`${w} wake up`} />
          </View>
        ))}
        <View style={styles.gapTop}>
          <Go label="next" busy={busy || sleep.weeknight.start === sleep.weeknight.end || sleep.weekend.start === sleep.weekend.end} onPress={onSleep} />
        </View>
      </Step>

      {/* 4 */}
      <Step visible={shown(3)} titleTop={titleTop} formTop={formTop} title="how careful should talkie be?"
        sub={bold ? "plays out loud more often, buzzes when it isn't sure" : "plays out loud only when it's sure it's OK"}>
        <CarefulBold bold={bold} onChange={setBoldState} />
        <View style={styles.gapTop}>
          <Go label="next" busy={busy} onPress={onBold} />
        </View>
      </Step>

      {/* 5 */}
      <Step visible={shown(4)} titleTop={titleTop} formTop={formTop} title="here's what a knock sounds like"
        sub="you'll hear it when a message waits for later">
        <View style={styles.row}>
          <Go label="again" light busy={busy}
            onPress={() => void Walkie.playSampleKnock().catch((e) => console.warn("sample knock failed", e))} />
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

function TimeStepper({ value, onStep, label }: { value: number; onStep: (dir: 1 | -1) => void; label: string }) {
  return (
    <View style={styles.stepper} accessible accessibilityRole="adjustable" accessibilityLabel={label}
      accessibilityValue={{ text: fmtTime(value) }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => onStep(e.nativeEvent.actionName === "increment" ? 1 : -1)}>
      <Tap onPress={() => onStep(-1)} hitSlop={8} pressScale={0.8} style={styles.arrow}>
        <Text style={styles.arrowText}>‹</Text>
      </Tap>
      <Text style={styles.time}>{fmtTime(value)}</Text>
      <Tap onPress={() => onStep(1)} hitSlop={8} pressScale={0.8} style={styles.arrow}>
        <Text style={styles.arrowText}>›</Text>
      </Tap>
    </View>
  );
}

const TRACK_W = 220;
const KNOB = 36;

/** The careful ↔ bold slider: tap or drag along the track; the knob settles on either end. */
function CarefulBold({ bold, onChange }: { bold: boolean; onChange: (b: boolean) => void }) {
  const x = useSharedValue(bold ? 1 : 0);
  useEffect(() => {
    x.value = withTiming(bold ? 1 : 0, { duration: 260, easing: EASE });
  }, [bold, x]);
  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: 4 + x.value * (TRACK_W - KNOB - 8) }] }));
  const fill = useAnimatedStyle(() => ({ width: 4 + KNOB / 2 + x.value * (TRACK_W - KNOB - 8) }));
  const pick = (locationX: number) => onChange(locationX > TRACK_W / 2);

  return (
    <View style={styles.slider}>
      <Text style={[styles.end, !bold && styles.endOn]} onPress={() => onChange(false)}>careful</Text>
      <View
        style={styles.track}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderGrant={(e) => pick(e.nativeEvent.locationX)}
        onResponderMove={(e) => pick(e.nativeEvent.locationX)}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="careful or bold"
        accessibilityValue={{ text: bold ? "bold" : "careful" }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(e) => onChange(e.nativeEvent.actionName === "increment")}
      >
        <Animated.View pointerEvents="none" style={[styles.fill, fill]} />
        <Animated.View pointerEvents="none" style={[styles.knob, knob]} />
      </View>
      <Text style={[styles.end, bold && styles.endOn]} onPress={() => onChange(true)}>bold</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { position: "absolute", left: 28, right: 28, alignItems: "center", zIndex: 25 },
  sub: { marginTop: 8, maxWidth: 280 },
  form: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  row: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8 },
  gapTop: { marginTop: 18 },
  sleepRow: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 10 },
  sleepLabel: { width: 84, fontSize: 13, color: MUTED, textAlign: "right", marginRight: 4 },
  dash: { color: FAINT, fontSize: 15 },
  stepper: { flexDirection: "row", alignItems: "center", height: 44, borderRadius: 99, backgroundColor: SOFT, paddingHorizontal: 4 },
  arrow: { width: 28, height: 44, alignItems: "center", justifyContent: "center" },
  arrowText: { fontSize: 22, color: MUTED, marginTop: -2 },
  time: { fontSize: 15, fontWeight: "600", color: INK, fontVariant: ["tabular-nums"], minWidth: 48, textAlign: "center" },
  slider: { flexDirection: "row", alignItems: "center", gap: 12 },
  end: { fontSize: 13.5, color: MUTED, paddingVertical: 8 },
  endOn: { color: INK, fontWeight: "600" },
  track: { width: TRACK_W, height: KNOB + 8, borderRadius: 99, backgroundColor: SOFT, justifyContent: "center" },
  fill: { position: "absolute", left: 0, top: 0, bottom: 0, borderRadius: 99, backgroundColor: SOFT_ON },
  knob: { position: "absolute", left: 0, width: KNOB, height: KNOB, borderRadius: 99, backgroundColor: INK },
  dots: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
  dot: { height: 6, borderRadius: 3, backgroundColor: INK },
});
