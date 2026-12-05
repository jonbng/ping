// The Bun/VPS registry: a JSON file so tokens survive relay restarts, behind the shared
// Promise-returning Registry interface. The Workers shell's twin is D1Registry (a D1 table).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Registration, Registry } from "./registry";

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

  async remove(deviceId: string, token?: string): Promise<void> {
    if (token !== undefined && this.regs.get(deviceId)?.token !== token) return;
    if (this.regs.delete(deviceId)) this.persist();
  }

  async get(deviceId: string): Promise<Registration | undefined> {
    return this.regs.get(deviceId);
  }
}
