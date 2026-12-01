// talkie://friend/<id>: the missed-message notification. Ask for that friend's focus (applied once boot
// is done and they're known), then back to the one screen.
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { View } from "react-native";
import { requestFocus } from "../../state/deeplink";

export default function FriendLink() {
  const { id } = useLocalSearchParams<{ id: string }>();
  useEffect(() => {
    if (typeof id === "string" && id) requestFocus(id);
    // App already open: back to the existing index (no second boot). Cold start: index replaces this.
    router.dismissTo("/");
  }, [id]);
  return <View style={{ flex: 1, backgroundColor: "#f6f5f2" }} />;
}
