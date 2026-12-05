// Dev-only visual check for <Blob> (not linked from anywhere; open /dev-blobs).
import { Redirect } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { cancelAnimation, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { Blob } from "../blob/Blob";
import { EYES, HAIRCUTS, HAIR_COLORS, SHAPES, type ShapeId } from "../blob/catalog";

const SHAPE_IDS = Object.keys(SHAPES) as ShapeId[];
const DEV_COLORS = ["#ff6b4a", "#2b2c31"]; // dark ink and light ink

function Toggle({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[styles.toggle, on && styles.toggleOn]}>
      <Text style={[styles.toggleText, on && styles.toggleTextOn]}>{label}: {on ? "on" : "off"}</Text>
    </Pressable>
  );
}

export default function DevBlobsRoute() {
  if (!__DEV__) return <Redirect href="/" />;
  return <DevBlobs />;
}

function DevBlobs() {
  const level = useSharedValue(0);
  const squeeze = useSharedValue(0);
  const [talking, setTalking] = useState(false);
  const [squeezed, setSqueezed] = useState(false);

  const toggleTalking = () => {
    cancelAnimation(level);
    if (talking) level.value = 0;
    else level.value = withRepeat(withTiming(1, { duration: 700 }), -1, true);
    setTalking(!talking);
  };
  const toggleSqueeze = () => {
    squeeze.value = withTiming(squeezed ? 0 : 1, { duration: 600 });
    setSqueezed(!squeezed);
  };

  let i = 0;
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <View style={styles.bar}>
        <Toggle label="level" on={talking} onPress={toggleTalking} />
        <Toggle label="squeeze" on={squeezed} onPress={toggleSqueeze} />
      </View>
      <View>
        <Text style={styles.label}>haircuts (round body, dark hair)</Text>
        <View style={styles.row}>
          {HAIRCUTS.map((hair) => (
            <Blob
              key={hair}
              avatar={{ color: "#ff6b4a", eyes: "dots", shape: "round", hair, hairColor: "#2b2422" }}
              size={84}
              level={level}
              squeeze={squeeze}
              phase={-(i++) * 1.7}
            />
          ))}
        </View>
      </View>
      <View>
        <Text style={styles.label}>hair colors (fringe, separate from the body color)</Text>
        <View style={styles.row}>
          {HAIR_COLORS.map((hairColor) => (
            <Blob
              key={hairColor}
              avatar={{ color: "#3ccf9e", eyes: "dots", shape: "round", hair: "fringe", hairColor }}
              size={84}
              level={level}
              squeeze={squeeze}
              phase={-(i++) * 1.7}
            />
          ))}
        </View>
      </View>
      {SHAPE_IDS.map((shape) =>
        DEV_COLORS.map((color) => (
          <View key={shape + color}>
            <Text style={styles.label}>{shape} {color}</Text>
            <View style={styles.row}>
              {EYES.map((eyes) => (
                <Blob
                  key={eyes}
                  avatar={{ color, eyes, shape, hair: "bowl", hairColor: "#8f6a45" }}
                  size={84}
                  level={level}
                  squeeze={squeeze}
                  phase={-(i++) * 1.7}
                />
              ))}
            </View>
          </View>
        )),
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, backgroundColor: "#f4f3ef" },
  bar: { flexDirection: "row", gap: 8, marginBottom: 12 },
  toggle: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, backgroundColor: "#e4e2dc" },
  toggleOn: { backgroundColor: "#1d1e22" },
  toggleText: { color: "#1d1e22", fontWeight: "600" },
  toggleTextOn: { color: "#ffffff" },
  label: { color: "#6b6b6b", marginTop: 8, marginBottom: 2, fontSize: 12 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
});
