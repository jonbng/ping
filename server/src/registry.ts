// deviceId -> push token. `Registry` is the interface both relay shells share (Promise-returning);
// the Bun relay's JSON-file implementation is BunRegistry in registry.bun.ts, and the Workers
// relay's is D1Registry (the D1 `registry` table). This file is runtime-neutral.
export interface Registration {
  deviceId: string;
  platform: "android" | "ios";
  token: string;
  environment?: "development" | "production";
  updatedAt: number;
}

export interface Registry {
  upsert(r: Omit<Registration, "updatedAt">): Promise<void>;
  remove(deviceId: string, token?: string): Promise<void>;
  get(deviceId: string): Promise<Registration | undefined>;
}
