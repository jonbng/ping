// State 7 (spec §5.2): a friend code field and "add", under your blob. Space does the request.
import { useState } from "react";
import { StyleSheet, Text } from "react-native";
import { Button, Field } from "./controls";
import { cleanCode } from "./forms";
import { Reveal } from "./Reveal";
import { type } from "./ui";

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
    <>
      <Reveal visible={visible} style={[styles.form, { top }]}>
        <Field
          style={styles.code}
          value={text}
          onChangeText={setText}
          placeholder="FOG-MOSS-27"
          autoCapitalize="characters"
          autoCorrect={false}
          autoComplete="off"
          returnKeyType="go"
          onSubmitEditing={submit}
          submitBehavior="submit"
          editable={visible && !busy}
          accessibilityLabel="friend's code"
        />
        <Button label={busy ? "adding…" : "add"} onPress={submit} disabled={!code} busy={busy} />
      </Reveal>
      <Reveal visible={visible} delay={100} style={[styles.hint, { top: top + 64 }]}>
        <Text style={type.sub}>ask a friend for their code</Text>
      </Reveal>
    </>
  );
}

const styles = StyleSheet.create({
  hint: { position: "absolute", left: 24, right: 24, alignItems: "center", zIndex: 25 },
  form: { position: "absolute", left: 0, right: 0, flexDirection: "row", justifyContent: "center", gap: 8, zIndex: 25 },
  code: { letterSpacing: 1.5, fontWeight: "500" },
});
