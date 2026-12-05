/** Server-only dubbing adapter. The caller must enforce opt-in and message ownership.
 * Jobs are asynchronous; do not put creation on the live audio delivery path.
 */
export type DubbingProject = { projectId: string; languageIds: string[] };
export function createElevenLabs(apiKey: string, request: (input: string, init?: RequestInit) => Promise<Response> = fetch) {
  return {
    async status(project: DubbingProject) {
      const response = await request(`https://api.elevenlabs.io/v1/dubbing/project/${encodeURIComponent(project.projectId)}/language/${encodeURIComponent(project.languageIds[0] ?? "")}`, {
        headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`ElevenLabs status failed (${response.status})`);
      const result = await response.json() as { status: string; outputs?: { lossless_audio?: string } };
      if (!["queued", "processing", "completed", "failed", "stale"].includes(result.status)) throw new Error("Invalid dubbing status");
      return { status: result.status, audioUrl: result.outputs?.lossless_audio };
    },
    async create(audio: Blob, targetLanguage: string, signal?: AbortSignal): Promise<DubbingProject> {
      if (!apiKey.trim()) throw new Error("ElevenLabs is not configured");
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(targetLanguage)) throw new Error("Invalid target language");
      if (!audio.size || audio.size > 8 * 1024 * 1024) throw new Error("Audio must be between 1 byte and 8 MiB");
      const body = new FormData();
      body.set("file", audio, "message.wav");
      body.set("target_language", targetLanguage);
      body.set("model_id", "dubbing_v2");
      const response = await request("https://api.elevenlabs.io/v1/dubbing/project", {
        method: "POST", headers: { "xi-api-key": apiKey }, body,
        signal: signal ?? AbortSignal.timeout(30_000),
      });
      // Avoid logging provider bodies, which may contain private source details.
      if (!response.ok) throw new Error(`ElevenLabs request failed (${response.status})`);
      const result = await response.json() as { project_id?: unknown; language_ids?: unknown };
      if (typeof result.project_id !== "string" || !Array.isArray(result.language_ids) || !result.language_ids.every((id) => typeof id === "string")) {
        throw new Error("Invalid ElevenLabs project response");
      }
      return { projectId: result.project_id, languageIds: result.language_ids };
    },
  };
}
