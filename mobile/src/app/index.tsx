// The app: one screen. Boots the stored identity, then keeps /events open while in the foreground.
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { createApi } from "../api/client";
import { connectEvents } from "../api/events";
import { httpBase, RELAY_URL, SECRET } from "../config";
import { BG, Space } from "../space/Space";
import { hideStatus, showStatus, StatusPill } from "../space/StatusPill";
import { boot } from "../state/boot";
import { clearIdentity, loadIdentity } from "../state/identity";
import { useStore } from "../state/store";

const RETRY_MAX_MS = 30000;

/** Token of the stored identity, once loaded; null while signed out. */
let currentToken: string | null = null;
const api = createApi({ baseUrl: httpBase(), secret: SECRET, getToken: () => currentToken });

/** Back to a fresh, signed-out store (the relay no longer knows our token). */
function resetToOnboarding() {
  const s = useStore.getState();
  s.setFriends([]);
  useStore.setState({ me: null, threads: {}, focusedId: null, mode: "name" });
}

export default function Index() {
  const insets = useSafeAreaInsets();
  const [booted, setBooted] = useState(false);
  // The bearer token of a ready session; /events is open while this is set and the app is active.
  const [token, setToken] = useState<string | null>(null);

  // Boot: retry quietly (with a pill) if the relay can't be reached; plain background meanwhile.
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = 2000;
    const attempt = async () => {
      try {
        let loaded: string | null = null;
        const result = await boot({
          api,
          identity: {
            load: async () => {
              const id = await loadIdentity();
              loaded = id?.token ?? null;
              currentToken = loaded;
              return id;
            },
            clear: clearIdentity,
          },
          walkie: Walkie,
        });
        if (!live) return;
        hideStatus();
        if (result === "ready") {
          useStore.getState().setMode("field");
          setToken(loaded);
        } else {
          currentToken = null;
          useStore.getState().setMode("name");
        }
        setBooted(true);
      } catch {
        if (!live) return;
        showStatus("can't reach talkie, retrying…", 0);
        timer = setTimeout(attempt, delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      }
    };
    attempt();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Live updates while the app is in the foreground.
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setActive(s === "active"));
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!token || !active) return;
    return connectEvents({
      url: RELAY_URL,
      secret: SECRET,
      token,
      onEvent: (e) => useStore.getState().applyEvent(e),
      onOpen: () => {
        api
          .friends()
          .then((list) => useStore.getState().setFriends(list))
          .catch(() => {});
      },
      onAuthFail: () => {
        currentToken = null;
        setToken(null);
        clearIdentity().catch(() => {});
        resetToOnboarding();
      },
    });
  }, [token, active]);

  return (
    <View style={styles.root}>
      <StatusBar style="dark" />
      {booted ? <Space /> : null}
      <StatusPill top={insets.top + 12} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: BG },
});
