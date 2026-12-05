// Streaming speech-to-text while someone talks: OpenAI's realtime transcription session with
// gpt-live-transcribe. The relay feeds it each frame as it arrives, shows the text-so-far to both people, and
// saves the final transcript. Any failure rejects `finish()`, and the caller falls back to the batch
// Transcriber on the saved audio.
import { cleanKeywords, type SpeechContext } from "./transcribe";
import { bytesToBase64 } from "./base64";

/** One message or utterance being transcribed while it's said. */
export interface LiveTranscript {
  /** PCM16 mono 16 kHz, in order. */
  push(pcm: Uint8Array): void;
  /** The audio has ended: resolves with the final transcript, rejects if the stream failed. */
  finish(): Promise<string>;
  /** Drop it (discarded message, relay stopping). */
  abort(): void;
}

export interface StreamingTranscriber {
  /** `onText` gets the whole text so far, trimmed, each time it grows. */
  open(onText: (soFar: string) => void, context?: SpeechContext): LiveTranscript;
}

/** Latency vs accuracy: higher waits for more audio before emitting text. */
export type StreamDelay = "minimal" | "low" | "medium" | "high" | "xhigh";

/** The subset of WebSocket the session uses, so tests can fake it. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

const URL = "wss://api.openai.com/v1/realtime?intent=transcription";
/** The transcription session takes 24 kHz or more (16000 is rejected). */
const RATE = 24_000;

export interface RealtimeOptions {
  model?: string;
  /** Languages to expect (ISO 639-1), e.g. ["da", "en"]. */
  languages?: string[];
  delay?: StreamDelay;
  /** How long to wait for the final transcript after the audio ends. Default 15000. */
  finalTimeoutMs?: number;
  connect?: (url: string, headers: Record<string, string>) => SocketLike;
  log?: (line: string) => void;
}

export class OpenAiRealtimeTranscriber implements StreamingTranscriber {
  constructor(
    private readonly apiKey: string,
    private readonly opts: RealtimeOptions = {},
  ) {}

  open(onText: (soFar: string) => void, context?: SpeechContext): LiveTranscript {
    const connect = this.opts.connect ?? ((url, headers) => new WebSocket(url, { headers } as any) as unknown as SocketLike);
    const keywords = cleanKeywords(context?.keywords ?? []);
    const transcription = {
      model: this.opts.model ?? "gpt-live-transcribe",
      ...(this.opts.languages?.length ? { languages: this.opts.languages } : {}),
      ...(this.opts.delay ? { delay: this.opts.delay } : {}),
      ...(context?.prompt ? { prompt: context.prompt } : {}),
      ...(keywords.length ? { keywords } : {}),
    };
    return new RealtimeSession(connect(URL, { Authorization: `Bearer ${this.apiKey}` }), transcription, this.opts.finalTimeoutMs ?? 15_000, onText);
  }
}

class RealtimeSession implements LiveTranscript {
  private ready = false;
  private queued: string[] = [];
  private ending = false;
  private closed = false;
  private failure: Error | undefined;
  private text = "";
  private readonly up = new Upsampler();
  private settle?: { resolve(t: string): void; reject(e: Error): void };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: SocketLike,
    private readonly transcription: Record<string, unknown>,
    private readonly finalTimeoutMs: number,
    private readonly onText: (soFar: string) => void,
  ) {
    ws.onmessage = (ev) => this.onEvent(ev.data);
    ws.onerror = () => this.fail(new Error("realtime socket error"));
    ws.onclose = (ev) => this.fail(new Error(`realtime socket closed ${ev.code ?? ""} ${ev.reason ?? ""}`.trim()));
  }

  push(pcm: Uint8Array): void {
    if (this.ending || this.failure) return;
    this.append(this.up.push(pcm));
  }

  finish(): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.ending) {
      this.ending = true;
      this.append(this.up.flush());
      if (this.ready) this.commit();
    }
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
      this.timer = setTimeout(() => this.fail(new Error("realtime: no final transcript")), this.finalTimeoutMs);
    });
  }

  abort(): void {
    this.closed = true;
    this.failure ??= new Error("aborted");
    clearTimeout(this.timer);
    try {
      this.ws.close();
    } catch {}
  }

  private append(samples: Int16Array): void {
    if (samples.length === 0) return;
    const msg = JSON.stringify({ type: "input_audio_buffer.append", audio: bytesToBase64(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)) });
    if (this.ready) this.ws.send(msg);
    else this.queued.push(msg);
  }

  private commit(): void {
    this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  }

  private onEvent(raw: unknown): void {
    let e: { type?: string; delta?: unknown; transcript?: unknown; error?: { message?: string } };
    try {
      e = JSON.parse(String(raw));
    } catch {
      return;
    }
    switch (e.type) {
      case "session.created":
        this.ws.send(
          JSON.stringify({
            type: "session.update",
            session: { type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: RATE }, transcription: this.transcription, turn_detection: null } } },
          }),
        );
        return;
      case "session.updated": {
        if (this.ready) return;
        this.ready = true;
        for (const m of this.queued) this.ws.send(m);
        this.queued = [];
        if (this.ending) this.commit();
        return;
      }
      case "conversation.item.input_audio_transcription.delta":
        if (typeof e.delta !== "string" || !e.delta || this.failure) return;
        this.text += e.delta;
        this.onText(this.text.trim());
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const final = typeof e.transcript === "string" ? e.transcript.trim() : this.text.trim();
        clearTimeout(this.timer);
        this.closed = true;
        const s = this.settle;
        this.settle = undefined;
        try {
          this.ws.close();
        } catch {}
        s?.resolve(final);
        return;
      }
      case "conversation.item.input_audio_transcription.failed":
      case "error":
        this.fail(new Error(`realtime: ${e.error?.message ?? e.type}`));
        return;
    }
  }

  private fail(err: Error): void {
    if (this.closed && !this.settle) return;
    this.failure ??= err;
    clearTimeout(this.timer);
    const s = this.settle;
    this.settle = undefined;
    if (!this.closed) {
      this.closed = true;
      try {
        this.ws.close();
      } catch {}
    }
    s?.reject(this.failure);
  }
}

/** Streaming 16 kHz → 24 kHz PCM16 by linear interpolation: three samples out for every two in. */
export class Upsampler {
  private pending: number[] = [];
  private odd: number | undefined; // a byte left over from a chunk that split a sample

  push(bytes: Uint8Array): Int16Array {
    let i = 0;
    if (this.odd !== undefined && bytes.length > 0) {
      this.pending.push(toInt16(this.odd | (bytes[0] << 8)));
      this.odd = undefined;
      i = 1;
    }
    for (; i + 1 < bytes.length; i += 2) this.pending.push(toInt16(bytes[i] | (bytes[i + 1] << 8)));
    if (i < bytes.length) this.odd = bytes[i];
    // Each pair x0, x1 needs the next sample x2 to place its third output.
    const p = this.pending;
    const pairs = Math.max(0, Math.floor((p.length - 1) / 2));
    const out = new Int16Array(pairs * 3);
    for (let k = 0; k < pairs; k++) {
      const x0 = p[2 * k], x1 = p[2 * k + 1], x2 = p[2 * k + 2];
      out[3 * k] = x0;
      out[3 * k + 1] = Math.round(x0 + ((x1 - x0) * 2) / 3);
      out[3 * k + 2] = Math.round(x1 + (x2 - x1) / 3);
    }
    this.pending = p.slice(pairs * 2);
    return out;
  }

  /** The tail, without lookahead. */
  flush(): Int16Array {
    const p = this.pending;
    this.pending = [];
    this.odd = undefined;
    if (p.length === 2) return Int16Array.from([p[0], Math.round(p[0] + ((p[1] - p[0]) * 2) / 3), p[1]]);
    return Int16Array.from(p);
  }
}

const toInt16 = (u: number): number => (u & 0x8000 ? u - 0x10000 : u);
