// Shared look for the space's inputs and buttons (prototype `.nameform input`, `.go`, `.go.wide`).
import { StyleSheet } from "react-native";

export const INK = "#1d1e22";
export const SOFT = "#ebeae6";
export const MUTED = "#8d8e93";

export const ui = StyleSheet.create({
  input: {
    width: 190,
    height: 44,
    borderRadius: 99,
    backgroundColor: SOFT,
    paddingHorizontal: 18,
    fontSize: 16,
    color: INK,
    textAlign: "center",
  },
  go: { width: 44, height: 44, borderRadius: 99, backgroundColor: INK, alignItems: "center", justifyContent: "center" },
  wide: { width: "auto", paddingHorizontal: 22 },
  goText: { color: "#ffffff", fontSize: 15 },
  arrow: { color: "#ffffff", fontSize: 18 },
  disabled: { opacity: 0.35 },
});
