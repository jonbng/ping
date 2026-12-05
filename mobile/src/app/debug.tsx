// Hidden debug screen (spec §5.4), reached by long-pressing your own blob. The old PoC spike:
// re-register with the relay, hold to talk to a friend, watch events + latency marks. Runs as the
// stored identity (no A/B/C/D picker any more).
import { useCallback, useEffect, useRef, useState } from "react";
import {
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import type { Permission } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { createApi, type Friend, type Me } from "../api/client";
import { httpBase, RELAY_URL, SECRET } from "../config";
import { whyLine } from "../space/safety";
import { loadIdentity, type Identity } from "../state/identity";
import { useStore } from "../state/store";

type LogLine = { t: string; text: string; kind: "info" | "error" | "in" | "out" };

async function requestPermissions(): Promise<string[]> {
  if (Platform.OS !== "android") return [];
  const wanted: Permission[] = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  if (Number(Platform.Version) >= 33) wanted.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  const res = await PermissionsAndroid.requestMultiple(wanted);
  return Object.entries(res)
    .filter(([, v]) => v !== PermissionsAndroid.RESULTS.GRANTED)
    .map(([k]) => k.split(".").pop() ?? k);
}

let debugToken: string | null = null;
const api = createApi({ baseUrl: httpBase(), secret: SECRET, getToken: () => debugToken });

export default function Debug() {
  const [setup, setSetup] = useState<"loading" | "none" | "ready">("loading");
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [me, setMe] = useState<Me | null>(useStore.getState().me);
  const storeFriends = useStore((s) => s.friends);
  const [fetchedFriends, setFetchedFriends] = useState<Friend[]>([]);
  const friends = storeFriends.length ? storeFriends : fetchedFriends;
  const [picked, setPeer] = useState<string | null>(null);
  const peer = picked ?? friends[0]?.id ?? null;
  const peerName = friends.find((f) => f.id === peer)?.name ?? "—";
  const [registered, setRegistered] = useState<"no" | "yes" | "warm-only">("no");
  const [warm, setWarm] = useState(false);
  const [alwaysLoud, setAlwaysLoudState] = useState(true);
  const [micSource, setMicSourceState] = useState<Walkie.MicSource>("voice");
  const [battery, setBattery] = useState("?");
  const [talking, setTalking] = useState<"idle" | "waiting" | "live">("idle");
  const [lastMarks, setLastMarks] = useState<string>("");
  const [log, setLog] = useState<LogLine[]>([]);
  // Playback safety: why the last messages played or were held (spec §6.7), newest first.
  const [why, setWhy] = useState<string[]>([]);
  const loadWhy = useCallback(() => {
    Walkie.getRecentDecisions(60)
      .then((lines) =>
        setWhy(
          lines
            .map((l) => {
              try {
                return whyLine(JSON.parse(l));
              } catch {
                return null;
              }
            })
            .filter((l): l is string => l !== null)
            .slice(0, 20),
        ),
      )
      .catch((e) => console.warn("getRecentDecisions failed", e));
  }, []);
  useEffect(loadWhy, [loadWhy]);
  const txActive = useRef(false);

  const add = useCallback((text: string, kind: LogLine["kind"] = "info") => {
    const t = new Date().toLocaleTimeString([], { hour12: false });
    setLog((l) => [{ t, text, kind }, ...l].slice(0, 200));
  }, []);


  useEffect(() => {
    let live = true;
    (async () => {
      const id = await loadIdentity();
      if (!live) return;
      if (!id) {
        setSetup("none");
        return;
      }
      debugToken = id.token;
      setIdentity(id);
      setSetup("ready");
      try {
        const m = useStore.getState().me ?? (await api.me());
        if (live) setMe(m);
        if (!useStore.getState().friends.length) {
          const list = await api.friends();
          if (live) setFetchedFriends(list);
        }
      } catch (e: any) {
        add(`/me or /friends failed: ${e.message}`, "error");
      }
    })();
    return () => {
      live = false;
    };
  }, [add]);

  useEffect(() => {
    Walkie.getConfig().then((c) => {
      if (!c) return;
      setWarm(c.warmMode);
      setMicSourceState(c.micSource);
      add(`loaded saved config: ${c.displayName} (${c.deviceId.slice(0, 8)}) @ ${c.relayUrl}`);
      if (c.relayUrl !== RELAY_URL || c.secret !== SECRET) add("saved relay/secret differ — tap Register to update", "error");
    });
    Walkie.getBatteryOptimizationStatus().then(setBattery);
    Walkie.getAlwaysLoud().then(setAlwaysLoudState).catch(() => {});
    const subs = [
      Walkie.addListener("onPushToken", (e) => add(`FCM token ${e.token.slice(0, 12)}…`)),
      Walkie.addListener("onTalkCue", () => {
        setTalking("live");
        add("🎙 mic live — talk now", "out");
      }),
      Walkie.addListener("onIncomingTransmission", (e) => add(`◀ ${e.senderName} (${e.from}) is talking`, "in")),
      Walkie.addListener("onTransmissionEnded", (e) => add(`◀ ended${e.truncated ? " (truncated)" : ""}`, "in")),
      Walkie.addListener("onLatencyMarks", (e) => {
        const s = Object.entries(e.marks)
          .map(([k, v]) => `${k}=${v}`)
          .join(" ");
        setLastMarks(`${e.role}: ${s}`);
        add(`marks ${e.role}: ${s}`);
      }),
      Walkie.addListener("onError", (e) => {
        if (e.code === "E_WARM_STOPPED") setWarm(false);
        add(`${e.code}: ${e.message}`, "error");
      }),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [add]);

  const register = async () => {
    const missing = await requestPermissions();
    if (missing.length) add(`permissions not granted: ${missing.join(", ")}`, "error");
    if (!identity || !me) {
      add("no identity / profile yet", "error");
      return;
    }
    try {
      await Walkie.configure({ relayUrl: RELAY_URL, deviceId: identity.id, secret: SECRET, displayName: me.name, token: identity.token });
      setRegistered("yes");
      add(`registered as ${me.name} (${identity.id.slice(0, 8)})`);
    } catch (e: any) {
      setRegistered("no");
      add(`register failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  const pressIn = async () => {
    if (txActive.current || !peer) return;
    txActive.current = true;
    setTalking("waiting");
    try {
      const { msgId } = await Walkie.startTransmitting(peer);
      add(`▶ to ${peerName} (${msgId.slice(0, 8)}) — wait for the buzz`, "out");
    } catch (e: any) {
      txActive.current = false;
      setTalking("idle");
      add(`talk failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  const pressOut = async () => {
    if (!txActive.current) return;
    txActive.current = false;
    setTalking("idle");
    await Walkie.stopTransmitting().catch((e) => add(`stop failed: ${e.message}`, "error"));
    add("▶ released", "out");
  };

  const toggleAlwaysLoud = async (on: boolean) => {
    setAlwaysLoudState(on);
    try {
      await Walkie.setAlwaysLoud(on);
      add(`always out loud ${on ? "on" : "off"}`);
    } catch (e: any) {
      setAlwaysLoudState(!on);
      add(`always out loud failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  const chooseMic = async (s: Walkie.MicSource) => {
    try {
      await Walkie.setMicSource(s);
      setMicSourceState(s);
      add(`mic source ${s}`);
    } catch (e: any) {
      add(`mic source failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  const toggleWarm = async (on: boolean) => {
    setWarm(on);
    try {
      await Walkie.setWarmMode(on);
      add(`warm mode ${on ? "on" : "off"}`);
    } catch (e: any) {
      setWarm(!on); // e.g. E_NOT_CONFIGURED: register first
      add(`warm mode failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  if (setup === "none") {
    return (
      <View style={[styles.root, { flex: 1 }]}>
        <Text style={styles.label}>Relay: {RELAY_URL}</Text>
        <Text>set up the app first</Text>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.root} keyboardShouldPersistTaps="handled">
      <Text style={styles.label}>Relay: {RELAY_URL}</Text>
      {!SECRET && <Text style={styles.error}>EXPO_PUBLIC_TALKIE_SECRET is not set (mobile/.env.local)</Text>}
      <Text style={styles.label}>I am</Text>
      <Text>
        {me ? `${me.name} · ${me.code}` : setup === "loading" ? "loading…" : "?"}
        {identity ? `  (${identity.id.slice(0, 8)})` : ""}
      </Text>
      <Pressable style={styles.button} onPress={register}>
        <Text style={styles.buttonText}>Register {registered === "yes" ? "✓" : ""}</Text>
      </Pressable>

      <Text style={styles.label}>Talk to</Text>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {friends.length === 0 && <Text style={styles.label}>no friends yet</Text>}
        {friends.map((f) => (
          <Pressable key={f.id} onPress={() => setPeer(f.id)} style={[styles.chip, peer === f.id && styles.chipOn]}>
            <Text style={peer === f.id ? { color: "white" } : undefined}>{f.name}</Text>
          </Pressable>
        ))}
      </View>
      <Pressable
        onPressIn={pressIn}
        onPressOut={pressOut}
        disabled={!peer}
        style={[styles.talk, talking === "waiting" && styles.talkWaiting, talking === "live" && styles.talkLive]}
      >
        <Text style={styles.talkText}>
          {talking === "idle" ? `Hold to talk to ${peerName}` : talking === "waiting" ? "Wait…" : "Talk!"}
        </Text>
      </Pressable>

      <View style={[styles.row, { alignItems: "center" }]}>
        <Text style={{ flex: 1 }}>Warm mode (always connected)</Text>
        <Switch value={warm} onValueChange={toggleWarm} />
      </View>
      <View style={[styles.row, { alignItems: "center" }]}>
        <Text style={{ flex: 1 }}>Always out loud (ignores the gate; testing)</Text>
        <Switch value={alwaysLoud} onValueChange={toggleAlwaysLoud} />
      </View>
      <View style={[styles.row, { alignItems: "center" }]}>
        <Text style={{ width: 60 }}>Mic</Text>
        {(["voice", "mic"] as const).map((s) => (
          <Pressable key={s} onPress={() => chooseMic(s)} style={[styles.chip, micSource === s && styles.chipOn]}>
            <Text style={micSource === s ? { color: "white" } : undefined}>{s}</Text>
          </Pressable>
        ))}
      </View>
      <View style={[styles.row, { alignItems: "center" }]}>
        <Text style={{ flex: 1 }}>Battery optimization: {battery}</Text>
        <Pressable
          style={styles.small}
          onPress={() =>
            Walkie.openBatteryOptimizationSettings().then(() =>
              setTimeout(() => Walkie.getBatteryOptimizationStatus().then(setBattery), 3000),
            )
          }
        >
          <Text>Exempt</Text>
        </Pressable>
      </View>

      {lastMarks ? <Text style={styles.marks}>{lastMarks}</Text> : null}

      <View style={styles.row}>
        <Text style={styles.label}>Why it played (last 20)</Text>
        <Pressable style={styles.small} onPress={loadWhy}>
          <Text>Refresh</Text>
        </Pressable>
      </View>
      {why.length === 0 ? <Text style={styles.log}>no decisions yet</Text> : null}
      {why.map((l, i) => (
        <Text key={i} style={styles.log}>
          {l}
        </Text>
      ))}

      <Text style={styles.label}>Log</Text>
      {log.map((l, i) => (
        <Text key={i} style={[styles.log, styles[l.kind]]}>
          {l.t} {l.text}
        </Text>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { padding: 16, gap: 8, backgroundColor: "white" },
  label: { fontSize: 12, color: "#666", marginTop: 4 },
  row: { flexDirection: "row", gap: 8 },
  button: { backgroundColor: "#208AEF", padding: 12, borderRadius: 8, alignItems: "center" },
  buttonText: { color: "white", fontWeight: "600" },
  chip: { paddingVertical: 6, paddingHorizontal: 14, borderRadius: 16, borderWidth: 1, borderColor: "#208AEF" },
  chipOn: { backgroundColor: "#208AEF" },
  talk: { height: 160, borderRadius: 80, backgroundColor: "#333", alignItems: "center", justifyContent: "center", marginVertical: 8 },
  talkWaiting: { backgroundColor: "#c98a00" },
  talkLive: { backgroundColor: "#1a9e4b" },
  talkText: { color: "white", fontSize: 22, fontWeight: "700" },
  small: { borderWidth: 1, borderColor: "#999", borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 },
  marks: { fontFamily: "monospace", fontSize: 11, backgroundColor: "#f3f3f3", padding: 6 },
  log: { fontFamily: "monospace", fontSize: 11 },
  info: { color: "#333" },
  error: { color: "#c0392b" },
  in: { color: "#1f6feb" },
  out: { color: "#1a9e4b" },
});
