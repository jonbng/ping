// State 1 (spec §5.2): "what do your friends call you?", a pill input and →.
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput } from "react-native";
import { cleanName, NAME_MAX } from "./forms";
import { Reveal } from "./Reveal";
import { INK, MUTED, ui } from "./ui";

type Props = {
  visible: boolean;
  titleTop: number;
  formTop: number;
  onSubmit: (name: string) => void;
};

export function NameStep({ visible, titleTop, formTop, onSubmit }: Props) {
  const [text, setText] = useState("");
  const name = cleanName(text);
  const submit = () => {
    if (name) onSubmit(name);
  };

  return (
    <>
      <Reveal visible={visible} style={[styles.title, { top: titleTop }]}>
        <Text style={styles.titleText}>what do your friends call you?</Text>
      </Reveal>
      <Reveal visible={visible} style={[styles.form, { top: formTop }]}>
        <TextInput
          style={ui.input}
          value={text}
          onChangeText={setText}
          placeholder="your name"
          placeholderTextColor={MUTED}
          maxLength={NAME_MAX}
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={submit}
          submitBehavior="blurAndSubmit"
          editable={visible}
          accessibilityLabel="your name"
        />
        <Pressable
          onPress={submit}
          disabled={!name}
          style={[ui.go, !name && ui.disabled]}
          accessibilityRole="button"
          accessibilityLabel="next"
          accessibilityState={{ disabled: !name }}
        >
          <Text style={ui.arrow}>→</Text>
        </Pressable>
      </Reveal>
    </>
  );
}

const styles = StyleSheet.create({
  title: { position: "absolute", left: 24, right: 24, alignItems: "center", zIndex: 25 },
  titleText: { fontSize: 17, fontWeight: "600", letterSpacing: -0.2, color: INK, textAlign: "center" },
  form: { position: "absolute", left: 0, right: 0, flexDirection: "row", justifyContent: "center", gap: 8, zIndex: 25 },
});
