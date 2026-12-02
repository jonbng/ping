// talkie://friend/<id>: the missed-message notification (and the held one, with ?replay=latest). Ask for that friend's focus (applied once boot
// is done and they're known), then back to the one screen.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { View } from "react-native";
import { requestFocus, requestReplayLatest } from "../../state/deeplink";

export default function FriendLink() {
  const { id, replay } = useLocalSearchParams<{ id: string; replay?: string }>();
  useEffect(() => {
    if (typeof id === "string" && id) {
      if (replay === "latest") requestReplayLatest(id);
      requestFocus(id);
    }
    // App already open: back to the existing index (no second boot). Cold start: index replaces this.
    router.dismissTo("/");
  }, [id, replay]);
  return <View style={{ flex: 1, backgroundColor: "#f6f5f2" }} />;
}
