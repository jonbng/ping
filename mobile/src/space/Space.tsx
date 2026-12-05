// The one screen (spec §5.2). Every state is a layout of the same blobs; nothing navigates.
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, BackHandler, Keyboard, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedKeyboard,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Walkie from "../../modules/expo-walkie-service/src";
import type { Avatar } from "../blob/catalog";
import { RELAY_URL, SECRET } from "../config";
import { loadIdentity, saveIdentity } from "../state/identity";
import { api, startSession } from "../state/session";
import { useStore, type Mode } from "../state/store";
import { ADD_FIELD_Y, AddFriend } from "./AddFriend";
import { Scanner } from "../pingcode/Scanner";
import { BlobMaker } from "./BlobMaker";
import { cleanName, errorCopy, profilePatch } from "./forms";
import { FriendBlob } from "./FriendBlob";
import { createBusyGate, retryOnce } from "./gate";
import { CallView } from "./CallView";
import { callLayout, callTranscriptBand, layout, ME, seatBeside, type Layout, type Spot } from "./layout";
import { MeCard } from "./MeCard";
import { NAME_STEP_BOTTOM, NameStep } from "./NameStep";
import { askBasics, offerAfterPermissions } from "./permissions";
import { SafetySteps } from "./SafetySteps";
import { SoundMaker } from "./SoundMaker";
import { sameSound, soundJson, type Sound } from "../sound/catalog";
import { draftSound, pickSound } from "../sound/draft";
import { useSoundLevels } from "../sound/useSoundLevels";
import { Lens } from "../photo/Lens";
import { Pebbles } from "../photo/Pebbles";
import { usePhoto } from "../photo/state";
import { PhotoViewer } from "../photo/Viewer";
import { requestSafetyPermissions } from "./safetyPermissions";
import { nextOverride, overrideLabel } from "./safety";
import { showStatus } from "./StatusPill";
import { Thread } from "./Thread";
import { stopReplay } from "../talk/replay";
import { useCall } from "../talk/call";
import { joinCall, openFriend, unlatch, useTalk, useTalkEvents } from "../talk/useTalk";
import { levelFor, squeezeFor } from "../talk/values";
import type { Friend } from "../api/client";

export const BG = "#f6f5f2";
const EASE = Easing.bezier(0.22, 1, 0.36, 1);
/** Before you've made your blob: a small grey one with dot eyes. */
const PLACEHOLDER: Avatar = { color: "#c9c8c3", eyes: "dots", shape: "round", hair: "bald", hairColor: "#5c3a26" };
/** What the grey blob turns into when you start making yours (prototype). */
const FIRST_BLOB: Avatar = { color: "#ff6b4a", eyes: "dots", shape: "pebble", hair: "tuft", hairColor: "#5c3a26" };
/** The "your code is …" pill after onboarding: shown once the blob has flown to its corner. */
const CODE_PILL_DELAY_MS = 500;
const CODE_PILL_MS = 2400;
/** Native configure: one retry after this long, then the restart pill for RESTART_PILL_MS. */
const CONFIGURE_RETRY_MS = 1000;
const RESTART_PILL = "something went wrong — restart Ping to talk";
const RESTART_PILL_MS = 4000;
/** Clearance kept between a focused input and the top of the soft keyboard. */
const KEYBOARD_GAP = 16;
/** The thread's band in the 320 × 660 design space: under the focused blob, above the bottom row. */
const THREAD_TOP = 236;
const THREAD_BOTTOM = 660 - 92;
/** Modes that settle back into the field on back / tapping empty space. */
const AWAY: readonly Mode[] = ["focus", "me", "edit", "editSound", "add", "lens"];
/** Scanning steps back to your code (add), not all the way out. */
const toAdd = () => useStore.getState().setMode("add");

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

/** A friend's blob: tap opens focus, hold talks; wobbles with whoever's voice is between you. */
function TalkBlob(p: {
  friend: Friend;
  showName: boolean;
  spot: Spot | undefined;
  base: number;
  z: number;
  phase: number;
  /** Your blob waiting beside them while you hold them (live talk). */
  seat?: Spot;
  dim?: boolean;
  sub?: string;
  glance?: boolean;
}) {
  const id = p.friend.id;
  const hold = useTalk(id);
  return (
    <FriendBlob
      avatar={p.friend}
      name={p.friend.name}
      showName={p.showName}
      spot={p.spot}
      base={p.base}
      z={p.z}
      phase={p.phase}
      hold={hold}
      onPress={() => openFriend(id)}
      level={levelFor(id)}
      squeeze={squeezeFor(id)}
      awake={p.friend.here === true}
      glance={p.glance}
      seat={p.seat}
      dim={p.dim}
      sub={p.sub}
      // Screen readers can't hold and slide: "talk live" joins them directly (they must be here).
      actions={p.friend.here ? [{ name: "talkLive", label: "talk live", run: () => void joinCall(id) }] : undefined}
    />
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

  // The blob being made / edited (states 2 and "edit"); your `me` blob draws from it meanwhile.
  const [draftName, setDraftName] = useState("");
  const [draft, setDraft] = useState<Avatar>(FIRST_BLOB);
  // One request at a time. The gate's flag flips synchronously, so a second tap that lands before
  // React re-renders is ignored; `busy` (state) only drives the disabled buttons.
  const [busy, setBusy] = useState(false);
  const [gate] = useState(() => createBusyGate(setBusy));
  const making = mode === "make" || mode === "edit";
  // Make your sound (sound IDs spec §5.1): null follows the blob's default until the first pick.
  const [pickedSound, setPickedSound] = useState<Sound | null>(null);
  const soundMaking = mode === "sound" || mode === "editSound";
  useTalkEvents();

  // The thread keeps showing the last focused friend while it fades out.
  const [threadId, setThreadId] = useState(focusedId);
  if (focusedId && focusedId !== threadId) setThreadId(focusedId);
  const threadFriend = friends.find((f) => f.id === threadId);

  // A replay stops when focus changes (another friend, or leaving focus) and when the app leaves the foreground.
  useEffect(() => () => stopReplay(), [focusedId, mode]);
  // Opening a friend clears their held-message notification and its count (playback safety, spec §6.4).
  useEffect(() => {
    if (focusedId) Walkie.clearHeld(focusedId).catch((e) => console.warn("clearHeld failed", e));
  }, [focusedId]);

  // The You state's safety row: refreshed whenever you open it, and every 30 s while it shows the time left.
  const [safety, setSafety] = useState<Walkie.SafetyState | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const refreshSafety = useCallback(() => {
    Walkie.getSafety()
      .then((st) => {
        setSafety(st);
        setNow(Date.now());
      })
      .catch((e) => console.warn("getSafety failed", e));
  }, []);
  useEffect(() => {
    if (mode !== "me") return;
    refreshSafety();
    const t = setInterval(refreshSafety, 30_000);
    return () => clearInterval(t);
  }, [mode, refreshSafety]);
  const onOverride = () => {
    const next = nextOverride(safety?.override ?? null, safety?.hasHome === true);
    Walkie.setOverride(next?.kind ?? null, next?.minutes)
      .catch((e) => {
        console.warn("setOverride failed", e);
        showStatus("couldn't change that");
      })
      .finally(refreshSafety);
  };
  const onSetHome = () => {
    void (async () => {
      // Marking home needs location; ask for it here if onboarding was declined.
      const g = await requestSafetyPermissions();
      if (!g.location) {
        showStatus("ping needs your location for that", 2400);
        return;
      }
      showStatus("finding where you are…", 0);
      return Walkie.markHomeHere().catch(() => false);
    })()
      .then((ok) => {
        if (ok === undefined) return;
        showStatus(ok ? "home saved" : "couldn't tell where you are · try again by a window", 2400);
        refreshSafety();
      });
  };

  // After making your blob: the pills (your code, restart, battery) wait until the safety steps are done.
  const afterSafety = useRef<(() => void) | null>(null);
  const onSafetyDone = () => {
    const then = afterSafety.current;
    afterSafety.current = null;
    useStore.setState({ mode: "field", focusedId: null });
    then?.();
  };
  useEffect(() => {
    const sub = AppState.addEventListener("change", (st) => {
      if (st !== "active") stopReplay();
    });
    return () => sub.remove();
  }, []);

  // 380 ms wobble as feedback for each pick (the blob's `level`: wobble above 0.02).
  const level = useSharedValue(0);
  useSoundLevels(level);
  const wobble = () => {
    level.set(
      withSequence(withTiming(0.8, { duration: 60 }), withTiming(0.8, { duration: 200 }), withTiming(0, { duration: 120 })),
    );
  };

  const area = { w: width, h: height - insets.top - insets.bottom };
  const sx = area.w / 320;
  const sy = area.h / 660;
  const base = 150 * sx; // largest any blob gets (you, in the "me" state)

  // Live talk: the call is layered over the mode. Waiting = your blob drops down beside the friend you're
  // holding; call = just the two of you (touching when both are locked in).
  const call = useCall();
  const callFriend = call.with ? friends.find((f) => f.id === call.with) : undefined;
  const both = callFriend?.theirLatch === true;
  // Who's locked in: on a call it's you (and maybe them); invited, only them.
  const who = call.phase === "invited" ? "them" : both ? "both" : "me";
  // They left (or were never here): the call can't go on.
  useEffect(() => {
    if (call.phase !== "none" && callFriend && !callFriend.here) useCall.getState().clear();
  }, [call.phase, callFriend]);
  // Someone who's here locked in with you while you're in the app: show the call (you're invited).
  // Their unlock ends the invitation and forgets a dismissal, so their next lock-in invites you again.
  const inviter = friends.find((f) => f.theirLatch && f.here && !f.myLatch);
  useEffect(() => {
    const c = useCall.getState();
    for (const f of friends) if (!f.theirLatch && c.dismissed[f.id]) c.forget(f.id);
    if (c.phase === "invited" && (!inviter || inviter.id !== c.with)) c.clear();
    if (c.phase === "none" && inviter && !c.dismissed[inviter.id] && (mode === "field" || mode === "focus"))
      c.invite(inviter.id);
  }, [friends, inviter, mode]);

  const spots = useMemo((): Layout => {
    const screen = { w: area.w, h: area.h };
    const base = layout(mode, order, focusedId, screen);
    if ((call.phase === "call" || call.phase === "invited") && call.with && callFriend)
      return callLayout(call.with, who, screen);
    if (call.phase === "waiting" && call.with && base[call.with])
      return { ...base, [ME]: seatBeside(base[call.with], screen) };
    return base;
  }, [mode, order, focusedId, area.w, area.h, call.phase, call.with, callFriend, who]);
  const at = (s: Spot | undefined): Spot | undefined => (s ? { ...s, y: s.y + insets.top } : undefined);
  const y = (designY: number) => insets.top + designY * sy;

  // Keep the low inputs (name, friend code) above the soft keyboard: lift the whole space just enough.
  const [rootH, setRootH] = useState(height);
  const inputBottom =
    mode === "name" ? y(386) + NAME_STEP_BOTTOM : mode === "add" ? y(ADD_FIELD_Y) + 48 : making ? y(236) + 32 : 0;
  const keyboard = useAnimatedKeyboard();
  const liftStyle = useAnimatedStyle(() => {
    const kb = keyboard.height.value;
    const lift = inputBottom > 0 && kb > 0 ? Math.max(0, inputBottom + KEYBOARD_GAP - (rootH - kb)) : 0;
    return { transform: [{ translateY: -lift }] };
  });

  // A state change takes the keyboard with it.
  useEffect(() => {
    Keyboard.dismiss();
  }, [mode]);

  // Android back: focus / you / edit / add → field. On the field, the default (leave the app).
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        const m = useStore.getState().mode;
        if (m === "safety") return true; // the safety steps finish with "done"
        if (m === "make") {
          if (gate.isBusy()) return true; // creating you: stay put
          useStore.getState().setMode("name");
          return true;
        }
        if (m === "sound") {
          if (gate.isBusy()) return true;
          useStore.getState().setMode("make");
          return true;
        }
        if (m === "scan") {
          toAdd();
          return true;
        }
        if (!AWAY.includes(m)) return false;
        toField();
        return true;
      });
      return () => sub.remove();
    }, [gate]),
  );

  const onBackground = () => {
    Keyboard.dismiss();
    // Invited: tapping the empty background says "not now".
    if (useCall.getState().phase === "invited") return useCall.getState().dismiss();
    if (mode === "scan") return toAdd();
    if (AWAY.includes(mode)) toField();
  };
  const latchedWith = friends.find((f) => f.myLatch);
  const onMe = () => {
    // Invited: tapping yourself joins them.
    if (call.phase === "invited" && call.with) return void joinCall(call.with);
    // Live talk: on a call (or hands-free anywhere), tapping yourself hangs up.
    const withId = call.phase === "call" ? call.with : latchedWith?.id;
    if (withId) {
      unlatch(withId);
      const name = friends.find((f) => f.id === withId)?.name;
      if (name) showStatus(`saved to your history with ${name}`, 2200);
      return;
    }
    // Your own sound: tap yourself to hear it while making it, and on You.
    if (soundMaking) return playSound(draftSound(pickedSound, draft));
    if (mode === "me" && me?.sound) return playSound(me.sound);
    if (mode === "field" || mode === "focus") useStore.setState({ mode: "me", focusedId: null });
  };
  const playSound = (sound: Sound) => {
    Walkie.playSoundId(soundJson(sound), { moment: "maker" }).catch((e) => console.warn("sound failed", e));
  };

  // ---- name → make → field (state 1–3) ----
  const onName = (name: string) => {
    setDraftName(name);
    setDraft(FIRST_BLOB);
    setPickedSound(null);
    useStore.getState().setMode("make");
  };

  const onPick = (patch: Partial<Avatar>) => {
    setDraft((d) => ({ ...d, ...patch }));
    wobble();
  };

  // "that's me" on the blob: on to your sound. You're created when the sound is done too.
  const toSound = () => {
    if (!cleanName(draftName)) return;
    useStore.getState().setMode("sound");
  };

  const onPickSound = (patch: Partial<Omit<Sound, "v">>) => {
    const next = pickSound(pickedSound, draft, patch);
    setPickedSound(next);
    playSound(next);
  };

  const finishMake = () => {
    const name = cleanName(draftName);
    if (!name) return;
    void gate.run(async () => {
      // Nothing is kept unless both the relay user and the stored identity exist.
      let created;
      try {
        created = await api.createUser({ name, ...draft, sound: draftSound(pickedSound, draft) });
        await saveIdentity({ id: created.id, token: created.token });
      } catch (e) {
        showStatus(errorCopy(e));
        return;
      }
      let configured = true;
      try {
        await retryOnce(
          () =>
            Walkie.configure({
              relayUrl: RELAY_URL,
              deviceId: created.id,
              secret: SECRET,
              displayName: created.user.name,
              token: created.token,
            }),
          CONFIGURE_RETRY_MS,
        );
      } catch (e) {
        // The field still works (boot configures again on the next launch); talking doesn't until then.
        console.warn("native configure failed twice", e);
        configured = false;
      }
      startSession(created.token);
      useStore.getState().setMe({ ...created.user, code: created.code });
      // Pills in sequence: your code, then (if configure failed) the restart line, then the battery offer.
      const restartAt = CODE_PILL_DELAY_MS + CODE_PILL_MS + 300;
      const batteryAt = (configured ? restartAt : restartAt + RESTART_PILL_MS + 300) + 100;
      await askBasics();
      const code = created.code;
      afterSafety.current = () => {
        void offerAfterPermissions({ batteryOfferAfterMs: batteryAt });
        setTimeout(() => showStatus(`your code is ${code}`, CODE_PILL_MS), CODE_PILL_DELAY_MS);
        if (!configured) setTimeout(() => showStatus(RESTART_PILL, RESTART_PILL_MS), restartAt);
      };
      // Playback safety (spec §6.6): right after the microphone and notifications.
      useStore.setState({ mode: "safety", focusedId: null });
    });
  };

  // ---- edit my sound ----
  const onEditSound = () => {
    if (!me) return;
    setDraft({ color: me.color, eyes: me.eyes, shape: me.shape });
    setPickedSound(me.sound ?? null);
    useStore.getState().setMode("editSound");
  };

  const finishEditSound = () => {
    if (!me || gate.isBusy()) return;
    const sound = draftSound(pickedSound, draft);
    if (sameSound(me.sound, sound)) {
      useStore.getState().setMode("me");
      return;
    }
    void gate.run(async () => {
      try {
        useStore.getState().setMe(await api.updateMe({ sound }));
      } catch (e) {
        showStatus(errorCopy(e));
        return;
      }
      if (useStore.getState().mode === "editSound") useStore.getState().setMode("me");
    });
  };

  // ---- edit my blob ----
  const onEdit = () => {
    if (!me) return;
    setDraftName(me.name);
    setDraft({ color: me.color, eyes: me.eyes, shape: me.shape });
    useStore.getState().setMode("edit");
  };

  const finishEdit = () => {
    const name = cleanName(draftName);
    if (!me || !name || gate.isBusy()) return;
    const patch = profilePatch(me, { name, ...draft });
    if (Object.keys(patch).length === 0) {
      useStore.getState().setMode("me");
      return;
    }
    void gate.run(async () => {
      let updated;
      try {
        updated = await api.updateMe(patch);
      } catch (e) {
        showStatus(errorCopy(e));
        return;
      }
      useStore.getState().setMe(updated);
      if (useStore.getState().mode === "edit") useStore.getState().setMode("me");
      if (patch.name !== undefined) {
        // The native service announces you by this name ("{name} is talking"). In the background:
        // the edit is already saved; only a second failure is worth a pill.
        const displayName = updated.name;
        loadIdentity()
          .then((id) => {
            if (!id) return;
            return retryOnce(
              () => Walkie.configure({ relayUrl: RELAY_URL, deviceId: id.id, secret: SECRET, displayName, token: id.token }),
              CONFIGURE_RETRY_MS,
            );
          })
          .catch((e) => {
            console.warn("native configure failed twice", e);
            showStatus(RESTART_PILL, RESTART_PILL_MS);
          });
      }
    });
  };

  // ---- add a friend ----
  const onAddFriend = async (code: string): Promise<boolean> => {
    const added = await gate.run(async () => {
      try {
        const friend = await api.addFriend(code);
        useStore.getState().applyEvent({ type: "friend", friend });
        toField();
        return true;
      } catch (e) {
        showStatus(errorCopy(e));
        return false;
      }
    });
    return added === true;
  };

  const rowZ = (id: string) => {
    if (mode === "focus" && id === focusedId) return 15;
    if (mode === "field") return Math.max(1, 10 - order.indexOf(id));
    return 5;
  };

  const meSpot = at(spots[ME]);
  // Photos (photos design §2): every blob in root coordinates, for dropping a photo on a friend.
  const rootSpots = useMemo(() => {
    const out: Layout = {};
    for (const [id, sp] of Object.entries(spots)) out[id] = { ...sp, y: sp.y + insets.top };
    return out;
  }, [spots, insets.top]);
  const place = useCallback(
    (dx: number, dy: number, size: number): Spot => ({ x: dx * sx, y: insets.top + dy * sy, size: size * sx }),
    [sx, sy, insets.top],
  );
  // Pull yourself out of the corner: your blob becomes the camera.
  const openLens = () => {
    if (call.phase !== "none" || latchedWith) return;
    if (mode === "field" || mode === "focus") useStore.setState({ mode: "lens", focusedId: null });
  };

  return (
    <View style={styles.root} onLayout={(e) => setRootH(e.nativeEvent.layout.height)}>
      <Animated.View style={[StyleSheet.absoluteFill, liftStyle]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onBackground} accessible={false} />

        {friends.map((f, i) => {
          const onCallView = call.phase === "call" || call.phase === "invited";
          const inCall = onCallView && call.with === f.id;
          const waitingOn = call.phase === "waiting" && call.with === f.id;
          return (
            <TalkBlob
              key={f.id}
              friend={f}
              showName={(mode === "field" && !onCallView) || inCall}
              spot={at(spots[f.id])}
              base={base}
              z={rowZ(f.id)}
              phase={-(i + 1) * 1.7}
              seat={waitingOn ? at(spots[ME]) : undefined}
              dim={(call.phase === "waiting" && !waitingOn) || mode === "lens" || mode === "scan"}
              sub={
                inCall && call.phase === "call" && !f.theirLatch
                  ? "holds to talk"
                  : call.phase === "none" && mode === "field" && f.theirLatch && f.here
                    ? "on · hold to join"
                    : undefined
              }
              glance={call.phase === "none" && mode === "field" && f.here === true}
            />
          );
        })}

        <FriendBlob
          avatar={making || soundMaking ? draft : (me ?? PLACEHOLDER)}
          spot={meSpot}
          base={base}
          z={20}
          phase={0}
          onPress={onMe}
          onLongPress={() => router.push("/debug")}
          delayLongPress={600}
          onPull={openLens}
          actions={mode === "field" || mode === "focus" ? [{ name: "camera", label: "take or send a photo", run: openLens }] : undefined}
          level={level}
          label={
            call.phase === "call"
              ? `you, on a call with ${callFriend?.name ?? ""}: tap to hang up`
              : call.phase === "invited"
                ? `${callFriend?.name ?? ""} is on: tap to join`
                : "you"
          }
        />

        <FadeIn
          visible={call.phase === "waiting" && !!meSpot}
          style={[styles.seatHint, { top: (meSpot?.y ?? 0) + (meSpot?.size ?? 0) / 2 + 8, left: (meSpot?.x ?? 0) - 90 }]}
        >
          <Text style={styles.hintText}>slide onto yourself to stay on</Text>
        </FadeIn>

        <CallView
          friend={callFriend}
          meId={me?.id ?? null}
          meColor={me?.color ?? "#c9c8c3"}
          visible={call.phase === "call" || call.phase === "invited"}
          who={who}
          friendSpot={call.with ? at(spots[call.with]) : undefined}
          meSpot={meSpot}
          top={insets.top + callTranscriptBand({ w: area.w, h: area.h }).top}
          bottom={insets.top + callTranscriptBand({ w: area.w, h: area.h }).bottom}
          since={call.since}
        />

        {threadFriend ? (
          <Thread
            key={threadFriend.id}
            friend={threadFriend}
            visible={mode === "focus" && focusedId === threadFriend.id && call.phase !== "call" && call.phase !== "invited"}
            top={y(THREAD_TOP)}
            height={(THREAD_BOTTOM - THREAD_TOP) * sy}
            onBackground={onBackground}
          />
        ) : null}

        <FadeIn
          visible={mode === "field" && friends.length === 0 && !!me}
          style={[styles.emptyHint, { top: (meSpot?.y ?? 0) + (meSpot?.size ?? 0) / 2 + 8 }]}
        >
          <Text style={styles.hintText}>tap yourself to add a friend</Text>
        </FadeIn>

        <Lens
          avatar={me ?? PLACEHOLDER}
          spot={mode === "lens" ? meSpot : undefined}
          open={mode === "lens"}
          onShot={(shot) => usePhoto.getState().setShot(shot)}
        />
        <Pebbles open={mode === "lens"} place={place} spots={rootSpots} />

        <NameStep visible={mode === "name"} titleTop={y(340)} formTop={y(386)} onSubmit={onName} />

        <BlobMaker
          visible={making}
          top={y(236)}
          bottom={insets.bottom}
          name={draftName}
          avatar={draft}
          busy={busy}
          onName={setDraftName}
          onPick={onPick}
          onDone={mode === "edit" ? finishEdit : toSound}
        />

        <SoundMaker
          visible={soundMaking}
          top={y(222)}
          sound={draftSound(pickedSound, draft)}
          busy={busy}
          onPick={onPickSound}
          onDone={mode === "editSound" ? finishEditSound : finishMake}
        />

        <SafetySteps visible={mode === "safety"} titleTop={y(250)} formTop={y(330)} onDone={onSafetyDone} />

        <MeCard
          visible={mode === "me"}
          code={me?.code ?? ""}
          top={y(300)}
          onEdit={onEdit}
          onEditSound={onEditSound}
          onAdd={() => useStore.getState().setMode("add")}
          overrideText={overrideLabel(safety?.override ?? null, now)}
          onOverride={onOverride}
          onSetHome={onSetHome}
        />

        <AddFriend
          visible={mode === "add"}
          spot={mode === "add" ? meSpot : undefined}
          code={me?.code ?? ""}
          color={me?.color ?? PLACEHOLDER.color}
          y={y}
          busy={busy}
          onAdd={onAddFriend}
          onScan={() => useStore.getState().setMode("scan")}
        />
        <Scanner avatar={me ?? PLACEHOLDER} spot={mode === "scan" ? meSpot : undefined} open={mode === "scan"} onCode={onAddFriend} />
        <PhotoViewer />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: BG },
  emptyHint: { position: "absolute", right: 16, zIndex: 21 },
  seatHint: { position: "absolute", width: 180, alignItems: "center", zIndex: 21 },
  hintText: { fontSize: 12.5, color: "#8d8e93" },
});
