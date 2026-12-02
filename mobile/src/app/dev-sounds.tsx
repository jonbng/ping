// Dev-only tuning screen for sound IDs (sound IDs plan Task 4): every recipe, tap to play (open /dev-sounds).
import { Redirect } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { MOTIFS, PITCHES, VOICES, soundJson, type PitchId } from "../sound/catalog";

export default function DevSoundsRoute() {
  if (!__DEV__) return <Redirect href="/" />;
  return <DevSounds />;
}

function DevSounds() {
  const [pitch, setPitch] = useState<PitchId>("mid");
  const [last, setLast] = useState("");
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <View style={styles.row}>
        {PITCHES.map((p) => (
          <Pressable key={p} onPress={() => setPitch(p)} style={[styles.chip, p === pitch && styles.on]}>
            <Text style={[styles.text, p === pitch && styles.onText]}>{p}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.last}>{last || "tap a cell"}</Text>
      {VOICES.map((voice) => (
        <View key={voice} style={styles.block}>
          <Text style={styles.voice}>{voice}</Text>
          <View style={styles.row}>
            {MOTIFS.map((motif) => (
              <Pressable
                key={motif}
                style={styles.chip}
                onPress={() => {
                  setLast(`${voice} · ${motif} · ${pitch}`);
                  void Walkie.playSoundId(soundJson({ v: 1, voice, motif, pitch }), { moment: "maker" });
                }}
              >
                <Text style={styles.text}>{motif}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 20, paddingTop: 60, backgroundColor: "#f6f5f2", gap: 12 },
  block: { gap: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  voice: { fontSize: 15, fontWeight: "600", color: "#1d1e22" },
  chip: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 14, backgroundColor: "#eae9e5" },
  on: { backgroundColor: "#1d1e22" },
  text: { fontSize: 13, color: "#1d1e22" },
  onText: { color: "#f6f5f2" },
  last: { fontSize: 13, color: "#8a8b90" },
});
