// One app-wide UI-thread clock (seconds) for every <Blob>.
// It ticks only while the app is active and at least one focused screen shows a blob.
import { useIsFocused } from "expo-router";
import { useEffect } from "react";
import { AppState } from "react-native";
import { makeMutable, type SharedValue } from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";

const clock = makeMutable(0);
/** Bumped on every start/stop; a running loop exits once it no longer owns the current generation. */
const generation = makeMutable(0);

const MAX_STEP_S = 0.1; // a long frame hitch shouldn't jump the animation

function startLoop() {
  "worklet";
  const mine = generation.value + 1;
  generation.value = mine;
  let last = -1;
  const tick = (ts: number) => {
    if (generation.value !== mine) return;
    if (last >= 0) clock.value += Math.min((ts - last) / 1000, MAX_STEP_S);
    last = ts;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stopLoop() {
  "worklet";
  generation.value += 1;
}

let focusedConsumers = 0;
let appActive = AppState.currentState === "active";
let running = false;

function sync() {
  const want = appActive && focusedConsumers > 0;
  if (want === running) return;
  running = want;
  scheduleOnUI(want ? startLoop : stopLoop);
}

AppState.addEventListener("change", (s) => {
  appActive = s === "active";
  sync();
});

/** The shared blob clock. The calling component counts as a consumer while its screen is focused. */
export function useBlobClock(): SharedValue<number> {
  const focused = useIsFocused();
  useEffect(() => {
    if (!focused) return;
    focusedConsumers += 1;
    sync();
    return () => {
      focusedConsumers -= 1;
      sync();
    };
  }, [focused]);
  return clock;
}
