// The Workers registry: the same Promise-returning Registry interface the VPS relay's JSON file
// implements, over the D1 `registry` table (workers-relay design §7).
import type { Registration, Registry } from "../../../src/registry";

export class D1Registry implements Registry {
  constructor(private readonly db: D1Database) {}

  async upsert(r: Omit<Registration, "updatedAt">): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO registry (device_id, platform, token, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(device_id) DO UPDATE SET platform = excluded.platform, token = excluded.token, updated_at = excluded.updated_at`,
      )
      .bind(r.deviceId, r.platform, r.token, Date.now())
      .run();
  }

  async remove(deviceId: string): Promise<void> {
    await this.db.prepare("DELETE FROM registry WHERE device_id = ?").bind(deviceId).run();
  }

  async get(deviceId: string): Promise<Registration | undefined> {
    const r = await this.db
      .prepare("SELECT device_id, platform, token, updated_at FROM registry WHERE device_id = ?")
      .bind(deviceId)
      .first<Registration>();
    return r ?? undefined;
  }
}
