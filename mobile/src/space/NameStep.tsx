// State 1 (spec §5.2): "what do your friends call you?" and a pill input. The keyboard's return key
// goes on; the field focuses itself so the keyboard is already up.
import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, type TextInputInstance } from "react-native";
import { Field } from "./controls";
import { cleanName, NAME_MAX } from "./forms";
import { Reveal } from "./Reveal";
import { type } from "./ui";

/** Where the hint under the field ends, below formTop: Space lifts the step this far above the keyboard. */
export const NAME_STEP_BOTTOM = 64 + 19;
const FOCUS_DELAY_MS = 250; // after the reveal has started, so the keyboard doesn't race it

type Props = {
  visible: boolean;
  titleTop: number;
  formTop: number;
  onSubmit: (name: string) => void;
};

export function NameStep({ visible, titleTop, formTop, onSubmit }: Props) {
  const [text, setText] = useState("");
  const input = useRef<TextInputInstance>(null);
  const name = cleanName(text);
  const submit = () => {
    if (name) onSubmit(name);
  };

  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(() => input.current?.focus(), FOCUS_DELAY_MS);
    return () => clearTimeout(t);
  }, [visible]);

  return (
    <>
      <Reveal visible={visible} style={[styles.title, { top: titleTop }]}>
        <Text style={type.title}>what do your friends call you?</Text>
      </Reveal>
      <Reveal visible={visible} delay={80} style={[styles.form, { top: formTop }]}>
        <Field
          ref={input}
          value={text}
          onChangeText={setText}
          placeholder="your name"
          maxLength={NAME_MAX}
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="next"
          onSubmitEditing={submit}
          // An empty name keeps the keyboard up instead of closing it on a return that does nothing.
          submitBehavior={name ? "blurAndSubmit" : "submit"}
          editable={visible}
          accessibilityLabel="your name"
        />
      </Reveal>
      <Reveal visible={visible} delay={160} style={[styles.title, { top: formTop + 64 }]}>
        <Text style={type.sub}>you&apos;ll make your blob next</Text>
      </Reveal>
    </>
  );
}

const styles = StyleSheet.create({
  title: { position: "absolute", left: 24, right: 24, alignItems: "center", zIndex: 25 },
  form: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 25 },
});
