// Spike screen (spec §6.1, Android): register with the relay, hold to talk, watch events + latency marks.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import type { Permission } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";

const IDS = ["A", "B", "C", "D"] as const;
// Fixed relay (Caddy on the VPS → 127.0.0.1:8790). The secret comes from mobile/.env.local (git-ignored),
// inlined at bundle time: EXPO_PUBLIC_TALKIE_SECRET=<contents of secrets/relay-secret>.
const RELAY_URL = "wss://talkie.jonathanb.dk";
const SECRET = process.env.EXPO_PUBLIC_TALKIE_SECRET ?? "";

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

export default function Spike() {
  const [deviceId, setDeviceId] = useState<string>("A");
  const [displayName, setDisplayName] = useState("Alice");
  const [peer, setPeer] = useState<string>("B");
  const [registered, setRegistered] = useState<"no" | "yes" | "warm-only">("no");
  const [warm, setWarm] = useState(false);
  const [micSource, setMicSourceState] = useState<Walkie.MicSource>("voice");
  const [battery, setBattery] = useState("?");
  const [talking, setTalking] = useState<"idle" | "waiting" | "live">("idle");
  const [lastMarks, setLastMarks] = useState<string>("");
  const [log, setLog] = useState<LogLine[]>([]);
  const txActive = useRef(false);

  const add = useCallback((text: string, kind: LogLine["kind"] = "info") => {
    const t = new Date().toLocaleTimeString([], { hour12: false });
    setLog((l) => [{ t, text, kind }, ...l].slice(0, 200));
  }, []);

  useEffect(() => {
    Walkie.getConfig().then((c) => {
      if (!c) return;
      setDeviceId(c.deviceId);
      setDisplayName(c.displayName);
      setWarm(c.warmMode);
      setMicSourceState(c.micSource);
      add(`loaded saved config: ${c.deviceId} @ ${c.relayUrl}`);
      if (c.relayUrl !== RELAY_URL || c.secret !== SECRET) add("saved relay/secret differ — tap Register to update", "error");
    });
    Walkie.getBatteryOptimizationStatus().then(setBattery);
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
    try {
      await Walkie.configure({ relayUrl: RELAY_URL, deviceId, secret: SECRET, displayName, token: "" /* spike screen is replaced in a later task */ });
      setRegistered("yes");
      add(`registered as ${deviceId}`);
    } catch (e: any) {
      setRegistered("no");
      add(`register failed: ${e.code ?? ""} ${e.message}`, "error");
    }
  };

  const pressIn = async () => {
    if (txActive.current) return;
    txActive.current = true;
    setTalking("waiting");
    try {
      const { msgId } = await Walkie.startTransmitting(peer);
      add(`▶ to ${peer} (${msgId.slice(0, 8)}) — wait for the buzz`, "out");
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

  return (
    <ScrollView contentContainerStyle={styles.root} keyboardShouldPersistTaps="handled">
      <Text style={styles.label}>Relay: {RELAY_URL}</Text>
      {!SECRET && <Text style={styles.error}>EXPO_PUBLIC_TALKIE_SECRET is not set (mobile/.env.local)</Text>}
      <Text style={styles.label}>Name</Text>
      <TextInput style={styles.input} value={displayName} onChangeText={setDisplayName} />

      <Picker label="I am" value={deviceId} onChange={setDeviceId} />
      <Pressable style={styles.button} onPress={register}>
        <Text style={styles.buttonText}>Register {registered === "yes" ? "✓" : ""}</Text>
      </Pressable>

      <Picker label="Talk to" value={peer} onChange={setPeer} />
      <Pressable
        onPressIn={pressIn}
        onPressOut={pressOut}
        style={[styles.talk, talking === "waiting" && styles.talkWaiting, talking === "live" && styles.talkLive]}
      >
        <Text style={styles.talkText}>
          {talking === "idle" ? `Hold to talk to ${peer}` : talking === "waiting" ? "Wait…" : "Talk!"}
        </Text>
      </Pressable>

      <View style={[styles.row, { alignItems: "center" }]}>
        <Text style={{ flex: 1 }}>Warm mode (always connected)</Text>
        <Switch value={warm} onValueChange={toggleWarm} />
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

      <Text style={styles.label}>Log</Text>
      {log.map((l, i) => (
        <Text key={i} style={[styles.log, styles[l.kind]]}>
          {l.t} {l.text}
        </Text>
      ))}
    </ScrollView>
  );
}

function Picker({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <View style={[styles.row, { alignItems: "center" }]}>
      <Text style={{ width: 60 }}>{label}</Text>
      {IDS.map((id) => (
        <Pressable key={id} onPress={() => onChange(id)} style={[styles.chip, value === id && styles.chipOn]}>
          <Text style={value === id ? { color: "white" } : undefined}>{id}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { padding: 16, gap: 8, backgroundColor: "white" },
  label: { fontSize: 12, color: "#666", marginTop: 4 },
  input: { borderWidth: 1, borderColor: "#ccc", borderRadius: 8, padding: 8, fontSize: 14, color: "black" },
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
