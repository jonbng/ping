// State 1 (spec §5.2): "what do your friends call you?", a pill input and →.
import { useState } from "react";
import { StyleSheet, Text } from "react-native";
import { Arrow, Field } from "./controls";
import { cleanName, NAME_MAX } from "./forms";
import { Reveal } from "./Reveal";
import { type } from "./ui";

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
        <Text style={type.title}>what do your friends call you?</Text>
      </Reveal>
      <Reveal visible={visible} delay={80} style={[styles.form, { top: formTop }]}>
        <Field
          value={text}
          onChangeText={setText}
          placeholder="your name"
          maxLength={NAME_MAX}
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={submit}
          submitBehavior="blurAndSubmit"
          editable={visible}
          accessibilityLabel="your name"
        />
        <Arrow onPress={submit} disabled={!name} />
      </Reveal>
      <Reveal visible={visible} delay={160} style={[styles.title, { top: formTop + 64 }]}>
        <Text style={type.sub}>you&apos;ll make your blob next</Text>
      </Reveal>
    </>
  );
}

const styles = StyleSheet.create({
  title: { position: "absolute", left: 24, right: 24, alignItems: "center", zIndex: 25 },
  form: { position: "absolute", left: 0, right: 0, flexDirection: "row", justifyContent: "center", gap: 8, zIndex: 25 },
});
