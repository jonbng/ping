import { requireNativeModule } from "expo";

const native = requireNativeModule<{
  getConnection(): { relayUrl: string; secret: string };
}>("ExpoWalkieService");
const connection = native.getConnection();
export const RELAY_URL = connection.relayUrl;
export const SECRET = process.env.EXPO_PUBLIC_PING_SECRET || connection.secret;
export function httpBase(): string {
  return RELAY_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
