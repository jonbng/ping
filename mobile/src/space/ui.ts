// The space's shared look: colors, type, motion, and the inputs and buttons (prototype `.nameform input`, `.go`).
import { Easing } from "react-native-reanimated";
import { StyleSheet } from "react-native";

export const BG = "#f6f5f2";
export const INK = "#1d1e22";
export const SOFT = "#ebeae6";
/** SOFT, one step deeper: selected chips, focused inputs, the fill behind a knob. */
export const SOFT_ON = "#e1e0db";
export const LINE = "#dcdbd6";
export const MUTED = "#8d8e93";
/** Labels and the smallest grey text: lighter than MUTED. */
export const FAINT = "#a4a5a9";

/** The one ease-out every transition shares (spec §5.1). */
export const EASE = Easing.bezier(0.22, 1, 0.36, 1);

/** Type scale: one title, body, small and a tiny label. */
export const type = StyleSheet.create({
  title: { fontSize: 19, fontWeight: "600", letterSpacing: -0.3, color: INK, textAlign: "center" },
  sub: { fontSize: 13.5, lineHeight: 19, color: MUTED, textAlign: "center" },
  body: { fontSize: 15, color: INK },
  small: { fontSize: 12.5, color: MUTED },
  label: { fontSize: 11, fontWeight: "500", color: FAINT, letterSpacing: 0.6, textTransform: "uppercase" },
});

export const ui = StyleSheet.create({
  input: {
    width: 200,
    height: 48,
    borderRadius: 99,
    backgroundColor: SOFT,
    paddingHorizontal: 20,
    fontSize: 16,
    color: INK,
    textAlign: "center",
  },
  inputFocused: { backgroundColor: SOFT_ON },
  go: { width: 48, height: 48, borderRadius: 99, backgroundColor: INK, alignItems: "center", justifyContent: "center" },
  wide: { width: "auto", minWidth: 88, paddingHorizontal: 24 },
  light: { backgroundColor: SOFT },
  goText: { color: "#ffffff", fontSize: 15, fontWeight: "500" },
  lightText: { color: INK },
  arrow: { color: "#ffffff", fontSize: 19, marginTop: -2 },
  disabled: { opacity: 0.3 },
});
