// The signed-in session: the API's bearer token and the live /events socket.
//
//   setApiToken(token)   the token `api` sends (boot sets it as soon as the identity loads).
//   startSession(token)  sets the token and keeps /events open while the app is in the foreground.
//                        Call it after a "ready" boot (index.tsx) and after onboarding creates the user
//                        (Task 18). Calling it again replaces the previous session.
//   endSession()         closes /events, forgets the token, turns warm mode off (best effort) so the
//                        native service stops reconnecting with a dead token.
// A 4401 on /events ends the session, clears the stored identity and resets the store to onboarding.
import { AppState, type NativeEventSubscription } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { createApi, type ServerEvent } from "../api/client";
import { useTranslation } from "../translation/preferences";
import { showStatus } from "../space/StatusPill";
import { connectEvents } from "../api/events";
import { httpBase, RELAY_URL, SECRET } from "../config";
import { clearPendingFocus } from "./deeplink";
import { clearIdentity } from "./identity";
import { startSoundSync } from "../sound/sync";
import { useStore } from "./store";

let token: string | null = null;

/** Relay events, after the store has applied them (for pills and other side effects outside the store). */
type EventListener = (e: ServerEvent) => void;
const eventListeners = new Set<EventListener>();
export function onServerEvent(fn: EventListener): () => void {
  eventListeners.add(fn);
  return () => eventListeners.delete(fn);
}
let closeEvents: (() => void) | null = null;
let appSub: NativeEventSubscription | null = null;

export const api = createApi({ baseUrl: httpBase(), secret: SECRET, getToken: () => token });

export function setApiToken(t: string | null): void {
  token = t;
}

/** Turn warm mode off without caring whether the native side was configured. */
export function stopWarmMode(): void {
  Walkie.setWarmMode(false).catch(() => {});
}

/** Back to a fresh, signed-out store (the relay no longer knows our token). */
export function resetToOnboarding(): void {
  clearPendingFocus();
  useStore.getState().setFriends([]);
  useStore.setState({ me: null, threads: {}, focusedId: null, mode: "name" });
}

function open(t: string) {
  if (closeEvents) return;
  void useTranslation.getState().load().then(async () => {
    const p = useTranslation.getState();
    if (p.language) await api.setVoiceTranslation({ enabled: p.enabled, language: p.language });
  }).catch(() => {
    if (useTranslation.getState().enabled) showStatus("voice translation needs a relay update");
  });
  closeEvents = connectEvents({
    url: RELAY_URL,
    secret: SECRET,
    token: t,
    onEvent: (e) => {
      useStore.getState().applyEvent(e);
      for (const fn of eventListeners) {
        try {
          fn(e);
        } catch (err) {
          console.warn("event listener failed", err);
        }
      }
    },
    onOpen: () => {
      api
        .friends()
        .then((list) => useStore.getState().setFriends(list))
        .catch(() => {});
    },
    onAuthFail: () => {
      endSession();
      clearIdentity().catch(() => {});
      resetToOnboarding();
    },
  });
}

function close() {
  closeEvents?.();
  closeEvents = null;
}

export function startSession(t: string): void {
  close();
  appSub?.remove();
  token = t;
  startSoundSync();
  if (AppState.currentState === "active") open(t);
  appSub = AppState.addEventListener("change", (s) => {
    if (s === "active") open(t);
    else close();
  });
}

export function endSession(): void {
  close();
  appSub?.remove();
  appSub = null;
  token = null;
  stopWarmMode();
}
