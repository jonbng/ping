// Hold to talk, and the live voice wobble (spec §5.3, Rulings R19, R20).
//
// - useTalk(friendId): tap/hold handlers for one friend's blob. Touch-down warms the mic
//   (prepareTransmitting); a release before 230 ms is a tap (cancelPrepare + openFriend, nothing reaches
//   the relay); at 230 ms the mic permission is checked and startTransmitting(friend) sends `start`.
// - useTalkEvents(): the native listeners, mounted once (in Space). Routes onLevel to the right
//   blob's level, shows the pills, and settles the squeeze.
//
// Per-frame values live in ./values (SharedValues), never in zustand.
import { useEffect, useState } from "react";
import { AppState, PermissionsAndroid, Platform } from "react-native";
import { Easing, withTiming } from "react-native-reanimated";
import * as Walkie from "../../modules/expo-walkie-service/src";
import type { MessageRow } from "../api/client";
import { heldCopy } from "../space/safety";
import { hideStatusIf, showStatus } from "../space/StatusPill";
import { api, onServerEvent } from "../state/session";
import { useStore } from "../state/store";
import { useCall } from "./call";
import { createTalkGate, type TalkTicket } from "./gate";
import { createHold, type Hold } from "./hold";
import { createLevelWatch, LEVEL_STALE_MS } from "./levels";
import { replay, stopReplay } from "./replay";
import { mergeThread } from "../space/threadData";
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
  ticket: TalkTicket;
  /** The threshold time: the bubble's start. */
  startedAt: number;
  msgId: string | null;
  /** startTransmitting resolved/rejected (or was never called). */
  startSettled: boolean;
  released: boolean;
  finished: boolean;
  cued: boolean;
  failed: boolean;
  /** The sticky "{name} hears you" pill. */
  pill: number | null;
  /** Live talk (spec §5.3): went hands-free; released without a stop. */
  latched: boolean;
  /** Resolves once startTransmitting settled (photos: the msgId to attach the photo to). */
  settled: Promise<void>;
  onSettled: () => void;
};

/** Closed from a hold's threshold until its start settled, the finger is up and its stop was sent. */
const gate = createTalkGate();
/** The talk being held (from the threshold until release). */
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

/** A raw voice level for this blob through the live path (mapping + stale decay); replay uses it too. */
export function showVoiceLevel(userId: string, raw: number): void {
  watch.level(userId, raw);
}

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

const talkable = () => {
  const { mode } = useStore.getState();
  return (mode === "field" || mode === "focus") && AppState.currentState === "active";
};

/** At the hold threshold. Returns null (nothing happens) if talking isn't possible right now. */
function startTalk(friendId: string): Outgoing | null {
  if (!talkable()) return null;
  const ticket = gate.enter();
  if (!ticket) return null; // an earlier talk is still settling
  const s: Outgoing = {
    friendId,
    ticket,
    startedAt: Date.now(),
    msgId: null,
    startSettled: false,
    released: false,
    finished: false,
    cued: false,
    failed: false,
    pill: null,
    latched: false,
    settled: Promise.resolve(),
    onSettled: () => {},
  };
  s.settled = new Promise<void>((res) => (s.onSettled = res));
  current = s;
  // A replay from the speaker would bleed into the mic.
  stopReplay();
  squeezeFor(friendId).value = withTiming(1, SQUEEZE_IN);
  void begin(s);
  return s;
}

async function begin(s: Outgoing) {
  if (!(await micGranted())) {
    fail(s, MIC_COPY);
    return startSettled(s);
  }
  // The permission dialog takes the touch, so a first-time hold usually ends here: nothing sent.
  if (s.released || s.failed) return startSettled(s);
  try {
    // A friend who is here hears this live and may talk back at once: use call audio (spec §6.2, §7.1).
    const here = useStore.getState().friends.find((f) => f.id === s.friendId)?.here === true;
    const { msgId } = await Walkie.startTransmitting(s.friendId, here);
    s.msgId = msgId;
    lastOut = { msgId, friendId: s.friendId };
  } catch (e) {
    const code = (e as { code?: string } | null)?.code;
    fail(s, code === "E_NO_MIC_PERMISSION" ? MIC_COPY : FAIL_COPY);
  }
  startSettled(s);
}

function startSettled(s: Outgoing) {
  s.startSettled = true;
  s.onSettled();
  s.ticket.settled({ needsStop: s.msgId !== null });
  finish(s);
}

/** Finger up / left, blob unmounted, or the app left the foreground. Idempotent. */
function stopTalk(s: Outgoing) {
  if (s.released) return;
  s.released = true;
  if (current === s) current = null;
  // Let go anywhere but on yourself: you float back up, and it was just a message.
  const call = useCall.getState();
  if (call.phase === "waiting" && call.with === s.friendId) call.clear();
  settle(s);
  s.ticket.released();
  finish(s);
}

/** Once released and the start has settled: send the stop, then the "sent" feedback. */
function finish(s: Outgoing) {
  if (!s.released || !s.startSettled || s.finished) return;
  s.finished = true;
  if (!s.msgId) return;
  Walkie.stopTransmitting()
    .catch(warn("stopTransmitting failed"))
    .finally(() => s.ticket.stopSent());
  // Released before the talk cue: nothing was recorded, the relay discards it.
  if (s.failed || !s.cued) return;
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
        startedAt: s.startedAt,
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

/**
 * Photos design §2.5: a photo resting on a friend talks to them, like holding their blob. Call at the threshold
 * (warm the mic with prepareTransmitting first). stop() ends the talk and tells you what the photo goes with:
 * the message id if something was said (past the talk cue), else null (send the photo on its own).
 */
export function startPhotoTalk(friendId: string): { stop(): Promise<string | null> } | null {
  const s = startTalk(friendId);
  if (!s) return null;
  return {
    stop: async () => {
      stopTalk(s);
      await s.settled;
      return s.msgId && s.cued && !s.failed ? s.msgId : null;
    },
  };
}

/** Unlatches I asked for, so the relay's "off" isn't reported as "{name} left". */
const unlatching = new Set<string>();

/**
 * The finger reached your own blob waiting beside them: lock in, hands-free, and the call begins. Only once the
 * talk has really started (its id is known) and only with a friend who is here. True if it latched.
 */
function latchTalk(s: Outgoing): boolean {
  const store = useStore.getState();
  const meId = store.me?.id;
  const here = store.friends.find((f) => f.id === s.friendId)?.here === true;
  if (!meId || !here || !s.msgId || s.failed || s.released) return false;
  s.latched = true;
  s.released = true;
  s.finished = true; // no stop: the talk goes on until unlatch
  if (current === s) current = null;
  settle(s);
  s.ticket.released();
  s.ticket.stopSent(); // other blobs can be held again (that unlatches this one, natively)
  store.applyLatch(meId, s.friendId, true);
  Walkie.setLatched(s.friendId, true).catch(warn("setLatched failed"));
  useCall.getState().enter(s.friendId);
  return true;
}

/** Hang up (tap your own blob while latched). */
export function unlatch(friendId: string) {
  const meId = useStore.getState().me?.id;
  if (!meId) return;
  unlatching.add(friendId);
  useStore.getState().applyLatch(meId, friendId, false);
  useCall.getState().clear();
  Walkie.setLatched(friendId, false).catch(warn("unlatch failed"));
}

/**
 * Join a call without the hold-and-slide: tap yourself when invited, or the screen reader's "talk live"
 * action. Starts a live talk to them and locks it in at once. The relay confirms it (onLatch), or rejects it
 * if they've gone, which ends the talk and the call (see the onLatch listener).
 */
export async function joinCall(friendId: string): Promise<void> {
  const store = useStore.getState();
  const meId = store.me?.id;
  if (!meId || store.friends.find((f) => f.id === friendId)?.here !== true) return;
  const ticket = gate.enter();
  if (!ticket) return; // a talk is still settling
  let started = false;
  try {
    if (!(await micGranted())) {
      showStatus(MIC_COPY);
      return;
    }
    stopReplay();
    const { msgId } = await Walkie.startTransmitting(friendId, true);
    started = true;
    lastOut = { msgId, friendId };
    useStore.getState().applyLatch(meId, friendId, true);
    await Walkie.setLatched(friendId, true);
    useCall.getState().enter(friendId);
  } catch (e) {
    const code = (e as { code?: string } | null)?.code;
    showStatus(code === "E_NO_MIC_PERMISSION" ? MIC_COPY : FAIL_COPY);
    // Started but couldn't lock in: don't leave the mic running.
    if (started) Walkie.stopTransmitting().catch(warn("stopTransmitting failed"));
    useStore.getState().applyLatch(meId, friendId, false);
  } finally {
    ticket.settled({ needsStop: false });
    ticket.released();
  }
}

/**
 * "Sam is talking · tap to listen" during a call (live talk spec §5.5): plays Sam's held message over the
 * call, without leaving it. If Sam is still talking, it plays as soon as the message ends.
 */
async function listenTo(from: string, msgId: string) {
  const find = () => useStore.getState().threads[from]?.find((r) => r.id === msgId);
  if (!find()) {
    try {
      const rows = await api.messages(from);
      const s = useStore.getState();
      s.setThread(from, mergeThread(s.threads[from] ?? [], rows));
    } catch (e) {
      console.warn("history fetch failed", e);
    }
  }
  const row = find();
  if (!row) return showStatus("couldn't play that");
  const play = (r: NonNullable<ReturnType<typeof find>>) => replay(r, (v) => showVoiceLevel(from, v));
  if (row.endedAt !== null) return play(row);
  showStatus(`${nameOf(from)} is still talking · it plays when they're done`, 2400);
  const stop = useStore.subscribe(() => {
    const r = find();
    if (r && r.endedAt !== null) {
      stop();
      clearTimeout(giveUp);
      play(r);
    }
  });
  const giveUp = setTimeout(stop, 120_000);
}

/** Who I'm latched to, if anyone. */
export function latchedTo(): string | null {
  return useStore.getState().friends.find((f) => f.myLatch)?.id ?? null;
}

/** A live stretch is open with this friend (either of us latched). */
function inStretchWith(): string | null {
  return useStore.getState().friends.find((f) => f.myLatch || f.theirLatch)?.id ?? null;
}

/** A tap on a friend: open their focus (from the field, focus, you, or add-a-friend). */
export function openFriend(id: string) {
  const { mode, focus } = useStore.getState();
  if (mode === "field" || mode === "focus" || mode === "me" || mode === "add") focus(id);
}

/**
 * Tap/hold handlers for one friend's blob. While an earlier talk is settling the press is ignored;
 * outside field/focus it can only be a tap.
 */
export function useTalk(friendId: string): Hold {
  const [hold] = useState(() => {
    let session: Outgoing | null = null;
    return createHold({
      thresholdMs: HOLD_MS,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      // On a call there's nothing to press: you're already talking.
      kind: () =>
        useCall.getState().phase === "call" ? "ignore" : !gate.isOpen() ? "ignore" : talkable() ? "hold" : "tap",
      onPrepare: () => void Walkie.prepareTransmitting().catch(warn("prepareTransmitting failed")),
      onCancel: () => void Walkie.cancelPrepare().catch(warn("cancelPrepare failed")),
      onStart: () => {
        session = startTalk(friendId);
      },
      onStop: () => {
        if (session) stopTalk(session);
        session = null;
      },
      onTap: () => openFriend(friendId),
      onLatch: () => {
        if (!session || !latchTalk(session)) return false;
        session = null;
        return true;
      },
    });
  });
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
        // They're here: you drop down beside them (slide onto yourself to stay on). Otherwise the usual pill.
        if (useStore.getState().friends.find((f) => f.id === s.friendId)?.here) useCall.getState().wait(s.friendId);
        else s.pill = showStatus(`${nameOf(s.friendId)} hears you`, 0);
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
      // Leaving the foreground mid-hold (call, home gesture) must still send the stop.
      AppState.addEventListener("change", (state) => {
        if (state === "active") return;
        if (current) stopTalk(current);
        // A call goes on with the screen off; the native side ends it if you really left (Home, another app),
        // and its latch "off" clears it here. Waiting or invited ends with the app.
        const call = useCall.getState();
        if (call.phase !== "call") call.clear();
      }),
      Walkie.addListener("onLatch", (e) => {
        const store = useStore.getState();
        store.applyLatch(e.by, e.with, e.on);
        const meId = store.me?.id;
        if (e.by !== meId || e.on) return;
        const call = useCall.getState();
        if (call.with === e.with) call.clear();
        if (e.rejected) showStatus(`${nameOf(e.with)} isn't here`);
        else if (!unlatching.delete(e.with)) showStatus(`${nameOf(e.with)} left`);
      }),
      // Spec §5.5: during a live stretch someone else's message is held; offer it without breaking in.
      Walkie.addListener("onTransmissionHeld", (e) => {
        const partner = inStretchWith();
        if (!partner || partner === e.from) return;
        // On a call the screen stays on the call: play it over the call. Otherwise open them.
        showStatus(`${nameOf(e.from) || "someone"} is talking · tap to listen`, 5000, () =>
          useCall.getState().phase === "call" ? void listenTo(e.from, e.msgId) : openFriend(e.from),
        );
      }),
      Walkie.addListener("onError", (e) => {
        const s = current;
        if (!s || NOT_SENDING.has(e.code)) return;
        fail(s, e.code === "E_NO_MIC_PERMISSION" ? MIC_COPY : FAIL_COPY);
      }),
    ];
    // Playback safety (spec §6.4): the receiver's phone held your message; they'll hear it when they look.
    const offHeld = onServerEvent((e) => {
      if (e.type !== "held") return;
      const copy = heldCopy(e, useStore.getState().me?.id, nameOf);
      if (copy) showStatus(copy, 2400);
    });
    return () => {
      subs.forEach((s) => s.remove());
      offHeld();
    };
  }, []);
}
