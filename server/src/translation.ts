import type { Database } from "bun:sqlite";
import type { createElevenLabs } from "./elevenlabs";
export const TRANSLATION_LANGUAGES = ["en", "da", "de", "es", "fr", "sv", "no", "it", "pt", "nl"];
type Job = { status: string; project_id: string | null; language_id: string | null; updated_at: number };
export class Translations {
  private checks = new Map<string, Promise<{ status: string; audioUrl?: string }>>();
  constructor(private db: Database, private provider: ReturnType<typeof createElevenLabs>) {}
  async start(id: string, language: string, audio: Blob) {
    const claimed = this.db.query("INSERT OR IGNORE INTO translations VALUES (?, ?, 'creating', NULL, NULL, ?)").run(id, language, Date.now());
    if (claimed.changes) {
      try {
        const p = await this.provider.create(audio, language);
        if (!p.languageIds.length) throw new Error("Missing language target");
        this.db.query("UPDATE translations SET status='pending', project_id=?, language_id=?, updated_at=? WHERE message_id=? AND language=?")
          .run(p.projectId, p.languageIds[0]!, Date.now(), id, language);
      } catch {
        // Do not automatically retry creation: a timeout can follow a billable project creation.
        this.db.query("UPDATE translations SET status='failed' WHERE message_id=? AND language=?").run(id, language);
      }
    }
    return { status: "pending" };
  }
  async status(id: string, language: string): Promise<{ status: string; audioUrl?: string }> {
    const row = this.db.query("SELECT * FROM translations WHERE message_id=? AND language=?").get(id, language) as Job | null;
    if (!row) return { status: "missing" };
    if (row.status === "failed") return { status: "failed" };
    if (!row.project_id || !row.language_id) return { status: Date.now() - row.updated_at > 60_000 ? "failed" : "pending" };
    const key = `${id}:${language}`;
    const existing = this.checks.get(key);
    if (existing) return existing;
    const check = this.provider.status({ projectId: row.project_id, languageIds: [row.language_id] }).then((s) => {
      const status = s.status === "completed" && s.audioUrl ? "ready" : ["failed", "stale"].includes(s.status) ? "failed" : "pending";
      if (status === "failed") this.db.query("UPDATE translations SET status='failed' WHERE message_id=? AND language=?").run(id, language);
      return { status, audioUrl: status === "ready" ? s.audioUrl : undefined };
    });
    this.checks.set(key, check);
    // Coalesce callers and limit provider polling. Signed URLs are refreshed after 5 seconds.
    void check.catch(() => { this.checks.delete(key); });
    setTimeout(() => this.checks.delete(key), 5000).unref();
    return check;
  }
}
