// State 7 (spec §5.2): adding a friend. Your Ping code blooms round your blob (they scan it), "scan theirs"
// turns your blob into the camera, and a friend code field stays below for typing. Space does the requests.
import { useState } from "react";
import { StyleSheet, Text } from "react-native";
import { PingCode } from "../pingcode/PingCode";
import type { Spot } from "./layout";
import { Button, Field } from "./controls";
import { cleanCode } from "./forms";
import { Reveal } from "./Reveal";
import { type } from "./ui";

type Props = {
  visible: boolean;
  /** Your blob's spot (root coordinates): your code is drawn round it. */
  spot: Spot | undefined;
  /** Your friend code and blob color. */
  code: string;
  color: string;
  /** Design-y → root-y. */
  y: (designY: number) => number;
  busy: boolean;
  /** Resolves true when the friend was added (the field is cleared). */
  onAdd: (code: string) => Promise<boolean>;
  onScan: () => void;
};

/** Where the field sits (design units), for Space's keyboard lift. */
export const ADD_FIELD_Y = 392;

export function AddFriend({ visible, spot, code: mine, color, y, busy, onAdd, onScan }: Props) {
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
      {spot && mine ? <PingCode code={mine} color={color} visible={visible} x={spot.x} y={spot.y} blobSize={spot.size} /> : null}
      <Reveal visible={visible} delay={250} style={[styles.center, { top: y(312) }]}>
        <Text style={type.small}>{mine}</Text>
      </Reveal>
      <Reveal visible={visible} delay={330} style={[styles.center, { top: y(340) }]}>
        <Button label="scan theirs" onPress={onScan} />
      </Reveal>
      <Reveal visible={visible} delay={400} style={[styles.form, { top: y(ADD_FIELD_Y) }]}>
        <Field
          style={styles.code}
          value={text}
          onChangeText={setText}
          placeholder="or type theirs"
          autoCapitalize="characters"
          autoCorrect={false}
          autoComplete="off"
          returnKeyType="go"
          onSubmitEditing={submit}
          submitBehavior="submit"
          editable={visible && !busy}
          accessibilityLabel="friend's code"
        />
        <Button label={busy ? "adding…" : "add"} light onPress={submit} disabled={!code} busy={busy} />
      </Reveal>
    </>
  );
}

const styles = StyleSheet.create({
  center: { position: "absolute", left: 24, right: 24, alignItems: "center", zIndex: 25 },
  form: { position: "absolute", left: 0, right: 0, flexDirection: "row", justifyContent: "center", gap: 8, zIndex: 25 },
  code: { letterSpacing: 1.5, fontWeight: "500" },
});
