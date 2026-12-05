// Hold to talk, and the live voice wobble (spec §5.3, Ruling R19).
//
// - useTalk(friendId): tap/hold handlers for one friend's blob. Touch-down warms the mic
//   (prepareTransmitting); a release before 230 ms is a tap (cancelPrepare + openFriend, nothing reaches
//   the relay); at 230 ms the mic permission is checked and startTransmitting(friend) sends `start`.
// - useTalkEvents(): the native listeners, mounted once (in Space). Routes onLevel to the right
//   blob's level, shows the pills, and settles the squeeze.
//
// Per-frame values live in ./values (SharedValues), never in zustand.
import { useEffect, useState } from "react";
import { PermissionsAndroid, Platform } from "react-native";
import { Easing, withTiming } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import type { MessageRow } from "../api/client";
import { hideStatusIf, showStatus } from "../space/StatusPill";
import { useStore } from "../state/store";
import { createHold, type Hold } from "./hold";
import { createLevelWatch, LEVEL_STALE_MS } from "./levels";
import { levelFor, squeezeFor } from "./values";

export const HOLD_MS = 230;
const SENT_MS = 1200;
const MIC_COPY = "Talkie needs the microphone";
const FAIL_COPY = "couldn't send";
const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const SQUEEZE_IN = { duration: 140, easing: EASE };
const SQUEEZE_OUT = { duration: 220, easing: EASE };
/** ~20 levels/s arrive; ease between them so the wobble doesn't step. */
const LEVEL_EASE = { duration: 60 };
/** Incoming msgIds remembered at once (each is dropped on onTransmissionEnded). */
const INCOMING_CAP = 32;
/** onError codes about receiving / the service, not the hold in progress. */
const NOT_SENDING = new Set(["E_PLAYBACK", "E_RX_SOCKET", "E_WARM_STOPPED", "E_NO_FIREBASE"]);

type Outgoing = {
  friendId: string;
  msgId: string | null;
  released: boolean;
  cued: boolean;
  failed: boolean;
  /** The sticky "{name} hears you" pill. */
  pill: number | null;
};

/** The hold in progress (null once released). */
let current: Outgoing | null = null;
/** The latest outgoing message: sender levels keep routing to that friend after release. */
let lastOut: { msgId: string; friendId: string } | null = null;
/** Incoming msgId → sender, and the "{name}" pill shown for it. */
const incoming = new Map<string, { from: string; pill: number | null }>();

const watch = createLevelWatch({
  staleMs: LEVEL_STALE_MS,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  show: (id, v) => {
    levelFor(id).value = withTiming(v, LEVEL_EASE);
  },
});

const warn = (what: string) => (e: unknown) => console.warn(what, e);

function nameOf(id: string): string {
  return useStore.getState().friends.find((f) => f.id === id)?.name ?? "";
}

function focusedOn(id: string): boolean {
  const s = useStore.getState();
  return s.mode === "focus" && s.focusedId === id;
}

function settle(s: Outgoing) {
  squeezeFor(s.friendId).value = withTiming(0, SQUEEZE_OUT);
  hideStatusIf(s.pill);
  s.pill = null;
}

function fail(s: Outgoing, copy: string) {
  if (s.failed) return;
  s.failed = true;
  settle(s);
  watch.reset(s.friendId);
  showStatus(copy);
}

/** RECORD_AUDIO: check, request if needed. */
async function micGranted(): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  const p = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
  try {
    if (await PermissionsAndroid.check(p)) return true;
    return (await PermissionsAndroid.request(p)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch (e) {
    console.warn("mic permission check failed", e);
    return false;
  }
}

async function startTalk(friendId: string) {
  const { mode } = useStore.getState();
  if (mode !== "field" && mode !== "focus") return;
  if (current) return; // one transmission at a time
  const s: Outgoing = { friendId, msgId: null, released: false, cued: false, failed: false, pill: null };
  current = s;
  squeezeFor(friendId).value = withTiming(1, SQUEEZE_IN);

  if (!(await micGranted())) {
    fail(s, MIC_COPY);
    if (current === s) current = null;
    return;
  }
  // The permission dialog takes the touch, so a first-time hold usually ends here: nothing sent.
  if (s.released || s.failed) {
    settle(s);
    return;
  }

  try {
    const { msgId } = await Walkie.startTransmitting(friendId);
    s.msgId = msgId;
    lastOut = { msgId, friendId };
  } catch (e) {
    const code = (e as { code?: string } | null)?.code;
    fail(s, code === "E_NO_MIC_PERMISSION" ? MIC_COPY : FAIL_COPY);
    return;
  }
  if (s.released) finishSend(s);
}

function stopTalk() {
  const s = current;
  if (!s) return;
  current = null;
  s.released = true;
  settle(s);
  // Still waiting for startTransmitting: startTalk finishes once it resolves.
  if (s.msgId) finishSend(s);
}

function finishSend(s: Outgoing) {
  Walkie.stopTransmitting().catch(warn("stopTransmitting failed"));
  // Released before the talk cue: nothing was recorded, the relay discards it.
  if (s.failed || !s.msgId || !s.cued) return;
  const { friendId, msgId } = s;
  const store = useStore.getState();
  store.bump(friendId);
  if (focusedOn(friendId)) {
    const meId = store.me?.id;
    const thread = store.threads[friendId] ?? [];
    if (meId && !thread.some((r) => r.id === msgId)) {
      const row: MessageRow = {
        id: msgId,
        from: meId,
        to: friendId,
        startedAt: Date.now(),
        endedAt: null,
        durationMs: null,
        truncated: false,
        transcript: null,
        transcriptStatus: "pending",
        heard: true,
        levels: "",
      };
      store.setThread(friendId, [row, ...thread]);
    }
  } else {
    showStatus(`sent to ${nameOf(friendId)}`, SENT_MS);
  }
}

/** A tap on a friend: open their focus (from the field, focus, you, or add-a-friend). */
export function openFriend(id: string) {
  const { mode, focus } = useStore.getState();
  if (mode === "field" || mode === "focus" || mode === "me" || mode === "add") focus(id);
}

/** Tap/hold handlers for one friend's blob. */
export function useTalk(friendId: string): Hold {
  const [hold] = useState(() =>
    createHold({
      thresholdMs: HOLD_MS,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      onPrepare: () => void Walkie.prepareTransmitting().catch(warn("prepareTransmitting failed")),
      onCancel: () => void Walkie.cancelPrepare().catch(warn("cancelPrepare failed")),
      onStart: () => void startTalk(friendId),
      onStop: stopTalk,
      onTap: () => openFriend(friendId),
    }),
  );
  // A blob that goes away mid-hold (friend list refetch) stops the transmission.
  useEffect(() => () => hold.leave(), [hold]);
  return hold;
}

/** The native talk events. Mount once. */
export function useTalkEvents(): void {
  useEffect(() => {
    const subs = [
      Walkie.addListener("onTalkCue", (e) => {
        const s = current;
        if (!s || s.failed || (s.msgId && s.msgId !== e.msgId)) return;
        s.cued = true;
        squeezeFor(s.friendId).value = withTiming(0, SQUEEZE_OUT);
        s.pill = showStatus(`${nameOf(s.friendId)} hears you`, 0);
      }),
      Walkie.addListener("onLevel", (e) => {
        if (e.role === "sender") {
          const friendId =
            lastOut?.msgId === e.msgId ? lastOut.friendId : current && !current.msgId ? current.friendId : null;
          if (friendId) watch.level(friendId, e.level);
        } else {
          const from = incoming.get(e.msgId)?.from;
          if (from) watch.level(from, e.level);
        }
      }),
      Walkie.addListener("onIncomingTransmission", (e) => {
        if (incoming.size >= INCOMING_CAP) incoming.clear();
        const pill = focusedOn(e.from) ? null : showStatus(nameOf(e.from) || e.senderName, 0);
        incoming.set(e.msgId, { from: e.from, pill });
      }),
      Walkie.addListener("onTransmissionEnded", (e) => {
        const inc = incoming.get(e.msgId);
        if (!inc) return;
        incoming.delete(e.msgId);
        watch.reset(inc.from);
        hideStatusIf(inc.pill);
      }),
      Walkie.addListener("onError", (e) => {
        const s = current;
        if (!s || NOT_SENDING.has(e.code)) return;
        fail(s, e.code === "E_NO_MIC_PERMISSION" ? MIC_COPY : FAIL_COPY);
      }),
    ];
    return () => subs.forEach((s) => s.remove());
  }, []);
}
