import type { MessageRow } from "../api/client";
import type { ReplayMessage } from "../talk/replayCore";

export async function prepareTranslation(m: MessageRow, o: {
  load(): Promise<void>;
  preferences(): { enabled: boolean; language: string | null };
  meId(): string | null | undefined;
  cancelled(): boolean;
  request(id: string, language: string, start: boolean): Promise<{ status: string; audioUrl?: string }>;
  waiting(): void;
  wait(): Promise<void>;
}): Promise<ReplayMessage> {
  await o.load();
  const { enabled, language } = o.preferences();
  if (o.cancelled() || !enabled || !language || m.to !== o.meId()) return m;
  const active = () => !o.cancelled() && o.preferences().enabled && o.preferences().language === language;
  if (!active()) return m;
  o.waiting();
  await o.request(m.id, language, true);
  for (let attempt = 0; attempt < 60; attempt++) {
    if (!active()) throw new Error("Translation cancelled");
    const result = await o.request(m.id, language, false);
    if (!active()) throw new Error("Translation cancelled");
    if (result.status === "ready" && result.audioUrl) {
      const url = new URL(result.audioUrl);
      if (url.protocol !== "https:") throw new Error("Invalid translation URL");
      return { ...m, translatedUri: url.href, levels: "", durationMs: 300_000 };
    }
    if (["failed", "missing"].includes(result.status)) throw new Error("Translation unavailable");
    await o.wait();
  }
  throw new Error("Translation timed out");
}
