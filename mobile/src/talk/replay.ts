// Replay a stored message (Task 20): expo-audio streams the WAV from the relay (with our auth headers),
// the levels envelope drives the wobble, and their message counts as heard once it plays to the end.
//
//   replay(msg, onLevel)  starts it (stopping any other replay); `onLevel` gets raw 0..1 levels, 0 at the end.
//   stopReplay()          stops whatever is replaying (focus change, background).
//   useReplaying(msgId)   for the bubble: null, "loading" or "playing".
// Errors show the pill "couldn't play that".
import { useTranslation } from "../translation/preferences";
import { prepareTranslation } from "../translation/prepare";
import { createAudioPlayer } from "expo-audio";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { create } from "zustand";
import type { MessageRow } from "../api/client";
import { showStatus } from "../space/StatusPill";
import { api } from "../state/session";
import { useStore } from "../state/store";
import { createReplayer, type ReplayState } from "./replayCore";

/** Status updates (and so level samples) every 50 ms: the envelope's own rate. */
const UPDATE_MS = 50;

const useReplayState = create<{ s: ReplayState }>(() => ({ s: null }));

// Playback safety (spec §6.4–§6.5): a replay takes Ping's volume lease as soon as it starts loading
// (before any sound) and gives it back when it ends. On the speaker, a media volume above mute and below
// the floor is raised for the replay and put back after. Headphones are only lowered to the in-ear cap.
// Mute stays mute. Quiet loudness leaves the stream alone.
let capped = false;
function capVolume(on: boolean) {
  if (on === capped) return;
  capped = on;
  try {
    Walkie.setReplayVolume(on);
  } catch (e) {
    console.warn("setReplayVolume failed", e);
  }
}

const replayer = createReplayer({
  prepare: (m, cancelled) => prepareTranslation(m, {
    load: () => useTranslation.getState().load(),
    preferences: () => useTranslation.getState(),
    meId: () => useStore.getState().me?.id,
    request: (id, language, start) => api.translation(id, language, start),
    cancelled,
    waiting: () => showStatus("translating…"),
    wait: () => new Promise((resolve) => setTimeout(resolve, 5000)),
  }),
  // Signed provider URLs must never receive Ping's relay secret or bearer token.
  open: (m) => createAudioPlayer(m.translatedUri ? { uri: m.translatedUri } : api.audioSource(m.id), { updateInterval: UPDATE_MS }),
  meId: () => useStore.getState().me?.id,
  isHeard: (id) =>
    Object.values(useStore.getState().threads).some((rows) => rows.some((r) => r.id === id && r.heard)),
  markHeard: async (id) => {
    await api.markHeard(id);
    // The relay echoes a `heard` event too; applyEvent counts each msgId once.
    const from = Object.values(useStore.getState().threads)
      .flat()
      .find((r) => r.id === id)?.from;
    if (from) useStore.getState().applyEvent({ type: "heard", msgId: id, from });
  },
  onState: (s) => {
    useReplayState.setState({ s });
    capVolume(s !== null);
  },
  onError: (e) => {
    console.warn("replay failed", e);
    showStatus(useTranslation.getState().enabled ? "couldn't translate · switch off to hear original" : "couldn't play that");
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});

export function replay(msg: MessageRow, onLevel: (v: number) => void): { stop(): void } {
  return replayer.replay(msg, onLevel);
}

export function stopReplay(): void {
  replayer.stopAll();
}

export function useReplaying(msgId: string): "loading" | "playing" | null {
  return useReplayState((st) => (st.s?.msgId === msgId ? (st.s.playing ? "playing" : "loading") : null));
}

/** The msgId replaying (or loading) right now; for taps, no subscription. */
export function currentReplay(): string | null {
  return replayer.current();
}
