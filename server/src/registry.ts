// deviceId -> push token. Optionally persisted to a JSON file so tokens survive relay restarts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Registration {
  deviceId: string;
  platform: "android" | "ios";
  token: string;
  updatedAt: number;
}

export class Registry {
  private readonly regs = new Map<string, Registration>();

  constructor(private readonly file?: string) {
    if (file && existsSync(file)) {
      for (const r of JSON.parse(readFileSync(file, "utf8")) as Registration[]) this.regs.set(r.deviceId, r);
    }
  }

  upsert(r: Omit<Registration, "updatedAt">): void {
    this.regs.set(r.deviceId, { ...r, updatedAt: Date.now() });
    this.persist();
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify([...this.regs.values()], null, 2));
  }

  remove(deviceId: string): void {
    if (this.regs.delete(deviceId)) this.persist();
  }

  get(deviceId: string): Registration | undefined {
    return this.regs.get(deviceId);
  }
}
