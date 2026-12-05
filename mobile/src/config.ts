export const RELAY_URL = "wss://ping-relay.jonathanb.dk";
export const SECRET: string = process.env.EXPO_PUBLIC_PING_SECRET ?? "";

export function httpBase(): string {
  return RELAY_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
