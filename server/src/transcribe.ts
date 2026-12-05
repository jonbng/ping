// Speech-to-text for ended messages: a one-at-a-time queue with a single retry, and an OpenAI transcriber.

export interface Transcriber {
  transcribe(file: Uint8Array, mime: string): Promise<string>;
}

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";

export class OpenAiTranscriber implements Transcriber {
  constructor(
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = 60_000,
  ) {}

  async transcribe(file: Uint8Array, mime: string): Promise<string> {
    const form = new FormData();
    form.set("model", "gpt-4o-mini-transcribe");
    form.set("file", new File([new Uint8Array(file)], "message.wav", { type: mime }));
    const res = await this.fetchFn(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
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
  save(id: string, status: TranscriptStatus, text?: string): void;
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
      this.opts.save(id, "none");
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
            text = await this.opts.transcriber!.transcribe(file.bytes, file.mime);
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
      this.opts.save(id, outcome.status, outcome.text);
    } catch (e) {
      log(`[transcribe] ${id} SAVE FAILED ${e}`);
    }
  }
}
