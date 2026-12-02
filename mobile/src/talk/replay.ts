// Replay a stored message (Task 20): expo-audio streams the WAV from the relay (with our auth headers),
// the levels envelope drives the wobble, and their message counts as heard once it plays to the end.
//
//   replay(msg, onLevel)  starts it (stopping any other replay); `onLevel` gets raw 0..1 levels, 0 at the end.
//   stopReplay()          stops whatever is replaying (focus change, background).
//   useReplaying(msgId)   for the bubble: null, "loading" or "playing".
// Errors show the pill "couldn't play that".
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

// Playback safety (spec §6.4–§6.5): a replay plays at Talkie's capped volume, like a Loud wake. The native
// lease is taken as soon as a replay starts loading (before any sound) and given back when it ends. It
// never raises your volume.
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
  open: (m) => createAudioPlayer(api.audioSource(m.id), { updateInterval: UPDATE_MS }),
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
    showStatus("couldn't play that");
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
