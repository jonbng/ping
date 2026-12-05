// deviceId -> push token, persisted to a JSON file so tokens survive relay restarts.
//
// `Registry` is the shared interface (Promise-returning); BunRegistry is the VPS relay's file-backed
// implementation. The Workers relay stores registrations in D1 (workers-relay design §7).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Registration {
  deviceId: string;
  platform: "android" | "ios";
  token: string;
  updatedAt: number;
}

export interface Registry {
  upsert(r: Omit<Registration, "updatedAt">): Promise<void>;
  remove(deviceId: string): Promise<void>;
  get(deviceId: string): Promise<Registration | undefined>;
}

export class BunRegistry implements Registry {
  private readonly regs = new Map<string, Registration>();

  constructor(private readonly file?: string) {
    if (file && existsSync(file)) {
      for (const r of JSON.parse(readFileSync(file, "utf8")) as Registration[]) this.regs.set(r.deviceId, r);
    }
  }

  async upsert(r: Omit<Registration, "updatedAt">): Promise<void> {
    this.regs.set(r.deviceId, { ...r, updatedAt: Date.now() });
    this.persist();
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify([...this.regs.values()], null, 2));
  }

  async remove(deviceId: string): Promise<void> {
    if (this.regs.delete(deviceId)) this.persist();
  }

  async get(deviceId: string): Promise<Registration | undefined> {
    return this.regs.get(deviceId);
  }
}
