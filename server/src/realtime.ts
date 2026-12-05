// Streaming speech-to-text while someone talks: ElevenLabs' realtime Scribe (scribe_v3_live). The relay
// feeds it each frame as it arrives — 16 kHz PCM16, which Scribe takes natively — shows the text-so-far
// to both people, and saves the committed transcript. Any failure rejects `finish()`, and the caller
// falls back to the batch Transcriber on the saved audio.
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
  /** `onText` gets the whole text so far, trimmed, each time it grows. A returned promise is awaited on the socket. */
  open(onText: (soFar: string) => void | Promise<void>, context?: SpeechContext): LiveTranscript;
}

/** The subset of WebSocket the session uses, so tests can fake it. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  /** A returned promise is part of the socket's lifetime (the Workers upgrade awaits it). */
  onmessage: ((ev: { data: unknown }) => void | Promise<void>) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

const URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/** The relay's frames are PCM16 mono 16 kHz — one of Scribe's native formats, sent as-is. */
const RATE = 16_000;

export interface RealtimeOptions {
  model?: string;
  /** Languages to expect (ISO 639-1), e.g. ["da", "en"]. */
  languages?: string[];
  /** How long to wait for the committed transcript after the audio ends. Default 15000. */
  finalTimeoutMs?: number;
  connect?: (url: string, headers: Record<string, string>) => SocketLike;
}

export class ElevenLabsRealtimeTranscriber implements StreamingTranscriber {
  constructor(
    private readonly apiKey: string,
    private readonly opts: RealtimeOptions = {},
  ) {}

  open(onText: (soFar: string) => void, context?: SpeechContext): LiveTranscript {
    const connect = this.opts.connect ?? ((url, headers) => new WebSocket(url, { headers } as any) as unknown as SocketLike);
    const keywords = cleanKeywords(context?.keywords ?? []);
    const q = new URLSearchParams({
      model_id: this.opts.model ?? "scribe_v3_live",
      audio_format: `pcm_${RATE}`,
      commit_strategy: "manual", // the relay commits when the audio ends
    });
    // The first language is the main one, the rest secondary; multilingual mode follows speakers
    // who switch mid-message.
    const [main, ...secondary] = this.opts.languages ?? [];
    if (main) {
      q.set("language_code", main);
      for (const l of secondary) q.append("secondary_languages", l);
      if (secondary.length) q.set("multilang_mode", "true");
    }
    for (const k of keywords) q.append("keyterms", k);
    return new RealtimeSession(connect(`${URL}?${q}`, { "xi-api-key": this.apiKey }), context?.prompt, this.opts.finalTimeoutMs ?? 15_000, onText);
  }
}

/** The events the API answers with before it closes the socket. Anything else it can send is progress. */
const FATAL = new Set([
  "error",
  "auth_error",
  "quota_exceeded",
  "transcriber_error",
  "input_error",
  "invalid_request",
  "commit_throttled",
  "unaccepted_terms",
  "rate_limited",
  "queue_overflow",
  "resource_exhausted",
  "session_time_limit_exceeded",
  "chunk_size_exceeded",
  "insufficient_audio_activity",
]);

class RealtimeSession implements LiveTranscript {
  private ready = false;
  private queued: Uint8Array[] = [];
  private ending = false;
  private closed = false;
  private failure: Error | undefined;
  /** Text of segments the model committed itself (about every 36 s of audio). */
  private committed = "";
  private firstSent = false;
  private settle?: { resolve(t: string): void; reject(e: Error): void };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: SocketLike,
    /** Rides the first audio chunk, so the model knows what the recording is. */
    private readonly prompt: string | undefined,
    private readonly finalTimeoutMs: number,
    private readonly onText: (soFar: string) => void | Promise<void>,
  ) {
    ws.onmessage = (ev) => this.onEvent(ev.data);
    ws.onerror = (ev) => this.fail(new Error(socketError(ev)));
    ws.onclose = (ev) => this.fail(new Error(`realtime socket closed ${ev.code ?? ""} ${ev.reason ?? ""}`.trim()));
  }

  push(pcm: Uint8Array): void {
    if (this.ending || this.failure) return;
    this.append(pcm);
  }

  finish(): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.ending) {
      this.ending = true;
      this.commit();
    }
    return new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
      this.timer = setTimeout(() => this.fail(new Error("realtime: no committed transcript")), this.finalTimeoutMs);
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

  private append(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    if (this.ready) this.sendChunk(bytes, false);
    else this.queued.push(bytes);
  }

  private commit(): void {
    if (this.ready) this.sendChunk(undefined, true);
    // Not ready yet: the queued audio goes first, then the commit (see session_started).
  }

  /** One `input_audio_chunk`; the very first also carries the prompt as `previous_text`. */
  private sendChunk(bytes: Uint8Array | undefined, commit: boolean): void {
    const msg: Record<string, unknown> = {
      message_type: "input_audio_chunk",
      audio_base_64: bytes ? bytesToBase64(bytes) : "",
      commit,
      sample_rate: RATE,
    };
    if (this.prompt && !this.firstSent) msg.previous_text = this.prompt;
    this.firstSent = true;
    this.ws.send(JSON.stringify(msg));
  }

  private onEvent(raw: unknown): void | Promise<void> {
    if (typeof raw === "string") return this.dispatch(raw);
    // workerd's default binaryType is "blob". String(blob) is "[object Blob]", which is not JSON,
    // so a partial would be dropped and the session would never start.
    const text = eventText(raw);
    if (text === undefined) return;
    if (typeof text === "string") return this.dispatch(text);
    return text.then((s) => this.dispatch(s));
  }

  private dispatch(raw: string): void | Promise<void> {
    let e: { message_type?: string; text?: unknown; error?: unknown };
    try {
      e = JSON.parse(raw);
    } catch {
      return;
    }
    switch (e.message_type) {
      case "session_started":
        if (this.ready) return;
        this.ready = true;
        for (const b of this.queued) this.sendChunk(b, false);
        this.queued = [];
        if (this.ending) this.sendChunk(undefined, true);
        return;
      case "partial_transcript": {
        if (this.failure) return;
        // Later partials replace earlier ones, and can repeat as keepalives; empty means no speech yet.
        const t = typeof e.text === "string" ? e.text.trim() : "";
        if (t) return this.onText(join(this.committed, t));
        return;
      }
      case "committed_transcript": {
        if (this.failure) return;
        this.committed = join(this.committed, typeof e.text === "string" ? e.text.trim() : "");
        if (!this.ending) return; // the model committed a long message's segment itself; keep streaming
        clearTimeout(this.timer);
        this.closed = true;
        const s = this.settle;
        this.settle = undefined;
        try {
          this.ws.close();
        } catch {}
        s?.resolve(this.committed);
        return;
      }
      case "warning":
      case "keyterms_update_rejected": // the session keeps its current list and stays open
        return;
    }
    if (e.message_type !== undefined && FATAL.has(e.message_type)) {
      const detail = typeof e.error === "string" && e.error ? e.error : e.message_type;
      this.fail(new Error(`realtime: ${detail}`));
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

const join = (a: string, b: string): string => (a ? (b ? `${a} ${b}` : a) : b);

/** Text, or a promise of text, for a websocket frame. Undefined if it isn't text. */
function eventText(raw: unknown): string | Promise<string> | undefined {
  if (typeof raw === "string") return raw;
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(raw);
  if (ArrayBuffer.isView(raw)) return new TextDecoder().decode(raw);
  if (typeof (raw as { text?: unknown } | null)?.text === "function") return (raw as Blob).text();
  return undefined;
}

function socketError(ev: unknown): string {
  const detail =
    ev instanceof Error
      ? ev.message
      : ev && typeof ev === "object" && "message" in ev && typeof (ev as { message: unknown }).message === "string"
        ? (ev as { message: string }).message
        : "";
  return detail ? `realtime socket error: ${detail}` : "realtime socket error";
}
