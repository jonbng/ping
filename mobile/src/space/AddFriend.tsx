// State 7 (spec §5.2): a friend code field and "add", under your blob. Space does the request.
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput } from "react-native";
import { cleanCode } from "./forms";
import { Reveal } from "./Reveal";
import { MUTED, ui } from "./ui";

type Props = {
  visible: boolean;
  top: number;
  busy: boolean;
  /** Resolves true when the friend was added (the field is cleared). */
  onAdd: (code: string) => Promise<boolean>;
};

export function AddFriend({ visible, top, busy, onAdd }: Props) {
  const [text, setText] = useState("");
  const code = cleanCode(text);
  const disabled = !code || busy;

  // Each visit starts empty (cleared on the way in, so the text doesn't vanish mid fade-out).
  const [shown, setShown] = useState(visible);
  if (visible !== shown) {
    setShown(visible);
    if (visible) setText("");
  }

  const submit = async () => {
    if (!code || busy) return;
    if (await onAdd(code)) setText("");
  };

  return (
    <Reveal visible={visible} style={[styles.form, { top }]}>
      <TextInput
        style={[ui.input, styles.code]}
        value={text}
        onChangeText={setText}
        placeholder="friend's code"
        placeholderTextColor={MUTED}
        autoCapitalize="characters"
        autoCorrect={false}
        autoComplete="off"
        returnKeyType="go"
        onSubmitEditing={submit}
        submitBehavior="submit"
        editable={visible && !busy}
        accessibilityLabel="friend's code"
      />
      <Pressable
        onPress={submit}
        disabled={disabled}
        style={[ui.go, ui.wide, disabled && ui.disabled]}
        accessibilityRole="button"
        accessibilityState={{ disabled, busy }}
      >
        <Text style={ui.goText}>add</Text>
      </Pressable>
    </Reveal>
  );
}

const styles = StyleSheet.create({
  form: { position: "absolute", left: 0, right: 0, flexDirection: "row", justifyContent: "center", gap: 8, zIndex: 25 },
  code: { letterSpacing: 1 },
});
