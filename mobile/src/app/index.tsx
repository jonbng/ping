// The app: one screen. Boots the stored identity, then starts the session (/events while foregrounded).
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { BG, Space } from "../space/Space";
import { hideStatus, showStatus, StatusPill } from "../space/StatusPill";
import { boot } from "../state/boot";
import { clearIdentity, loadIdentity } from "../state/identity";
import { isRetryableBootError } from "../state/retry";
import { focusLinksReady } from "../state/deeplink";
import { api, setApiToken, startSession, stopWarmMode } from "../state/session";
import { useStore } from "../state/store";

const RETRY_MAX_MS = 30000;

export default function Index() {
  const insets = useSafeAreaInsets();
  const [booted, setBooted] = useState(false);

  // Boot. If the relay can't be reached, retry with backoff behind a pill (plain background meanwhile).
  // Any other failure (relay HTTP error, native configure rejection) stops with "couldn't start talkie".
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
              setApiToken(loaded);
              return id;
            },
            clear: async () => {
              // 401 on /me: the relay forgot us; stop native warm mode from reconnecting with the dead token.
              stopWarmMode();
              await clearIdentity();
            },
          },
          walkie: Walkie,
        });
        if (!live) return;
        hideStatus();
        if (result === "ready" && loaded) {
          // Installs from before playback safety go through its steps once (spec §6.6).
          const safety = await Walkie.getSafety().catch(() => null);
          if (!live) return;
          useStore.getState().setMode(safety && !safety.onboarded ? "safety" : "field");
          startSession(loaded);
        } else {
          setApiToken(null);
          useStore.getState().setMode("name");
        }
        setBooted(true);
        // A missed-message link that arrived during boot opens that friend now (or once they load).
        focusLinksReady();
      } catch (e) {
        if (!live) return;
        if (isRetryableBootError(e)) {
          showStatus("can't reach talkie, retrying…", 0);
          timer = setTimeout(attempt, delay);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        } else {
          console.warn("boot failed", e);
          showStatus("couldn't start talkie", 0);
        }
      }
    };
    attempt();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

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
