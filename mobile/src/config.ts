export const RELAY_URL = "wss://talkie.jonathanb.dk";
export const SECRET: string = process.env.EXPO_PUBLIC_TALKIE_SECRET ?? "";

export function httpBase(): string {
  return RELAY_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
