import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import Walkie from "../../modules/expo-walkie-service/src";

// Placeholder: proves the native module links. The spike screen replaces this in Task 11.
export default function Index() {
  const [status, setStatus] = useState("checking module…");
  useEffect(() => {
    Walkie.getBatteryOptimizationStatus()
      .then((s) => setStatus(`battery: ${s}`))
      .catch((e: { code?: string }) => setStatus(`module linked (${e.code ?? "error"})`));
  }, []);
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      <Text>{status}</Text>
    </View>
  );
}
