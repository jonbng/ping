import { Stack } from "expo-router";

export default function RootLayout() {
  return (
    <Stack screenOptions={{ contentStyle: { backgroundColor: "#f6f5f2" } }}>
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="debug" options={{ title: "debug" }} />
      {/* The missed-message link: hands off to index at once, so no header and no transition. */}
      <Stack.Screen name="friend/[id]" options={{ headerShown: false, animation: "none" }} />
    </Stack>
  );
}
