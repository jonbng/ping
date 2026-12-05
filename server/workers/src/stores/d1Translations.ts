import type { TranslationJobs } from "../../../src/api";
import type { createElevenLabs } from "../../../src/elevenlabs";

type Job = { status: string; project_id: string | null; language_id: string | null; updated_at: number };
/** D1's atomic insert claims a message/language across isolates; ambiguous failures never auto-rebill. */
export class D1Translations implements TranslationJobs {
  constructor(private db: D1Database, private provider: ReturnType<typeof createElevenLabs>) {}
  async start(id: string, language: string, audio: Blob) {
    const result = await this.db.prepare("INSERT OR IGNORE INTO translations (message_id, language, status, updated_at) VALUES (?, ?, 'creating', ?)")
      .bind(id, language, Date.now()).run();
    if (result.meta.changes) {
      try {
        const p = await this.provider.create(audio, language);
        if (!p.languageIds.length) throw new Error("Missing language target");
        await this.db.prepare("UPDATE translations SET status='pending', project_id=?, language_id=?, updated_at=? WHERE message_id=? AND language=?")
          .bind(p.projectId, p.languageIds[0], Date.now(), id, language).run();
      } catch {
        await this.db.prepare("UPDATE translations SET status='failed' WHERE message_id=? AND language=?").bind(id, language).run();
      }
    }
    return { status: "pending" };
  }
  async status(id: string, language: string) {
    const row = await this.db.prepare("SELECT * FROM translations WHERE message_id=? AND language=?").bind(id, language).first<Job>();
    if (!row) return { status: "missing" };
    if (row.status === "failed") return { status: "failed" };
    if (!row.project_id || !row.language_id) return { status: Date.now() - row.updated_at > 60_000 ? "failed" : "pending" };
    const result = await this.provider.status({ projectId: row.project_id, languageIds: [row.language_id] });
    if (["failed", "stale"].includes(result.status)) {
      await this.db.prepare("UPDATE translations SET status='failed' WHERE message_id=? AND language=?").bind(id, language).run();
      return { status: "failed" };
    }
    return result.status === "completed" && result.audioUrl ? { status: "ready", audioUrl: result.audioUrl } : { status: "pending" };
  }
}
