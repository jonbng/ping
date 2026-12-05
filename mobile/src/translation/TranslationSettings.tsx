import { useEffect, useState } from "react";
import { Alert, Switch, Text, View } from "react-native";
import { Tap } from "../space/controls";
import { type } from "../space/ui";
import { LANGUAGES, useTranslation } from "./preferences";

export function TranslationSettings() {
  const p = useTranslation();
  const [choosing, setChoosing] = useState(false);
  const load = p.load;
  useEffect(() => { void load(); }, [load]);
  const save = (language: string | null, enabled: boolean) => {
    void p.save({ language, enabled }).catch(() => Alert.alert("Couldn't save translation settings", "Please try again."));
  };
  return <View style={{ width: 264, marginTop: 16, gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
      <Text style={type.body}>translate messages</Text>
      <Switch accessibilityLabel="Enable translation" value={p.enabled} disabled={!p.ready || p.saving || !p.language}
        onValueChange={(enabled) => save(p.language, enabled)} />
    </View>
    <Tap accessibilityRole="button" accessibilityLabel="Choose your native language" onPress={() => setChoosing(!choosing)}>
      <Text style={type.small}>native language · {LANGUAGES.find((l) => l.code === p.language)?.name ?? "choose"}</Text>
    </Tap>
    {choosing && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      {LANGUAGES.map((l) => <Tap key={l.code} accessibilityRole="button" accessibilityState={{ selected: p.language === l.code }}
        onPress={() => { save(l.code, p.enabled); setChoosing(false); }}>
        <Text style={type.small}>{l.name}</Text>
      </Tap>)}
    </View>}
    <Text style={type.small}>Translate received messages when you replay them. Audio is sent to ElevenLabs and may take a few minutes. Live messages play in their original language.</Text>
  </View>;
}
