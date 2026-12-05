// Speech-to-text on saved audio (the fallback when streaming fails, and after a restart): a one-at-a-time
// queue with a single retry, and an OpenAI gpt-transcribe transcriber.

/** Hints that help recognition: what the recording is, and names it may contain. */
export interface SpeechContext {
  prompt?: string;
  keywords?: string[];
}

/** Keywords must be single-line and free of < and > (the API rejects the whole request otherwise). */
export function cleanKeywords(words: readonly string[], max = 30): string[] {
  const out: string[] = [];
  for (const w of words) {
    const k = w.replace(/[<>\r\n]+/g, " ").trim().slice(0, 60);
    if (k && !out.includes(k)) out.push(k);
    if (out.length >= max) break;
  }
  return out;
}

export interface Transcriber {
  transcribe(file: Uint8Array, mime: string, context?: SpeechContext): Promise<string>;
}

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";

export interface OpenAiTranscriberOptions {
  model?: string;
  /** Languages to expect (ISO 639-1), e.g. ["da", "en"]. */
  languages?: string[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class OpenAiTranscriber implements Transcriber {
  constructor(
    private readonly apiKey: string,
    private readonly opts: OpenAiTranscriberOptions = {},
  ) {}

  async transcribe(file: Uint8Array, mime: string, context?: SpeechContext): Promise<string> {
    const form = new FormData();
    form.set("model", this.opts.model ?? "gpt-transcribe");
    form.set("file", new File([new Uint8Array(file)], "message.wav", { type: mime }));
    for (const l of this.opts.languages ?? []) form.append("languages[]", l);
    if (context?.prompt) form.set("prompt", context.prompt);
    for (const k of cleanKeywords(context?.keywords ?? [])) form.append("keywords[]", k);
    const fetchFn = this.opts.fetchFn ?? fetch;
    const res = await fetchFn(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`transcription failed: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as { text?: unknown };
    return typeof json.text === "string" ? json.text.trim() : "";
  }
}

export type TranscriptStatus = "done" | "failed" | "none";

export interface TranscriptionQueueOptions {
  transcriber?: Transcriber;
  load(id: string): Promise<{ bytes: Uint8Array; mime: string } | undefined>;
  /** May be async (the stores are Promise-returning in both shells). Failures are logged, never thrown. */
  save(id: string, status: TranscriptStatus, text?: string): void | Promise<void>;
  /** Names and setting for this recording. May be async (it reads users from a store). */
  context?: (id: string) => SpeechContext | undefined | Promise<SpeechContext | undefined>;
  log?: (line: string) => void;
}

const MAX_ATTEMPTS = 2;

export class TranscriptionQueue {
  private readonly pending: string[] = [];
  private running = false;
  private waiters: (() => void)[] = [];

  constructor(private readonly opts: TranscriptionQueueOptions) {}

  enqueue(id: string): void {
    if (!this.opts.transcriber) {
      void Promise.resolve(this.opts.save(id, "none")).catch((e) => (this.opts.log ?? console.log)(`[transcribe] ${id} SAVE FAILED ${e}`));
      return;
    }
    this.pending.push(id);
    if (!this.running) void this.drain();
  }

  idle(): Promise<void> {
    if (!this.running && this.pending.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      for (let id = this.pending.shift(); id !== undefined; id = this.pending.shift()) {
        await this.run(id);
      }
    } finally {
      this.running = false;
      const w = this.waiters;
      this.waiters = [];
      for (const r of w) r();
    }
  }

  private async run(id: string): Promise<void> {
    const log = this.opts.log ?? console.log;
    // Only loading and transcribing are retried; a failing save is logged once and the job moves on.
    let outcome: { status: TranscriptStatus; text?: string };
    try {
      const file = await this.opts.load(id);
      if (!file) {
        log(`[transcribe] ${id} FAILED no audio`);
        outcome = { status: "failed" };
      } else {
        let text: string | undefined;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS && text === undefined; attempt++) {
          try {
            text = await this.opts.transcriber!.transcribe(file.bytes, file.mime, await this.opts.context?.(id));
          } catch (e) {
            lastErr = e;
          }
        }
        if (text === undefined) {
          log(`[transcribe] ${id} FAILED ${lastErr}`);
          outcome = { status: "failed" };
        } else {
          outcome = { status: "done", text };
        }
      }
    } catch (e) {
      log(`[transcribe] ${id} FAILED ${e}`);
      outcome = { status: "failed" };
    }
    try {
      await this.opts.save(id, outcome.status, outcome.text);
    } catch (e) {
      log(`[transcribe] ${id} SAVE FAILED ${e}`);
    }
  }
}
