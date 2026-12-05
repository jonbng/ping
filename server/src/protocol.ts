// Relay wire protocol (spec §5.1).
// Binary frames: [u32 BE seq][u32 BE captureOffsetMs][payload]. Control messages are JSON text frames.

export const FRAME_HEADER_BYTES = 8;

export type Codec = "pcm16/16000" | "opus/48000";
const CODECS: readonly Codec[] = ["pcm16/16000", "opus/48000"];

export interface AudioFrame {
  seq: number;
  captureOffsetMs: number;
  payload: Uint8Array;
}

export function encodeFrame(f: AudioFrame): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(FRAME_HEADER_BYTES + f.payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, f.seq >>> 0, false);
  view.setUint32(4, f.captureOffsetMs >>> 0, false);
  out.set(f.payload, FRAME_HEADER_BYTES);
  return out;
}

export function decodeFrame(buf: Uint8Array): AudioFrame {
  if (buf.length < FRAME_HEADER_BYTES) throw new Error(`frame too short: ${buf.length} bytes`);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    seq: view.getUint32(0, false),
    captureOffsetMs: view.getUint32(4, false),
    payload: buf.subarray(FRAME_HEADER_BYTES),
  };
}

/**
 * Live audio over the receiver's /ctl socket (live talk spec §6.2, builder's call: /ctl, not a /live socket;
 * the workers-relay design §6.2 keeps this exact shape as PairDO → UserDO.ctlBytes): each binary frame is
 * prefixed with a u32 BE stream number so one socket can carry several streams — the conversation plus
 * anything played beside it. The `incoming` control names the stream; `streamEnd` closes it.
 */
export const STREAM_PREFIX_BYTES = 4;

export function encodeStreamFrame(stream: number, frame: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(STREAM_PREFIX_BYTES + frame.length);
  new DataView(out.buffer).setUint32(0, stream >>> 0, false);
  out.set(frame, STREAM_PREFIX_BYTES);
  return out;
}

export function decodeStreamFrame(buf: Uint8Array): { stream: number; frame: Uint8Array } {
  if (buf.length < STREAM_PREFIX_BYTES) throw new Error(`stream frame too short: ${buf.length} bytes`);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { stream: view.getUint32(0, false), frame: buf.subarray(STREAM_PREFIX_BYTES) };
}

export type StartControl = {
  type: "start";
  msgId: string;
  from: string;
  to: string;
  codec: Codec;
  clientPressAt: number;
  senderName?: string;
  /** "live": latched talk, kept as a transcript only (live talk spec §6.2). Default "message". */
  mode?: "message" | "live";
};

export type TxControl =
  | StartControl
  | { type: "end" }
  | { type: "ping"; t: number }
  /**
   * /ctl only: the app is in the foreground (live talk spec §6.1). streams: this app can take live audio over
   * this socket (binary frames prefixed with a stream number), so it doesn't open an /rx socket per utterance.
   */
  | { type: "here"; on: boolean; streams?: boolean }
  /** /ctl only: latch or unlatch to a friend (live talk spec §5.3). */
  | { type: "latch"; with: string; on: boolean };

export type ServerControl =
  | { type: "end"; truncated?: boolean }
  | { type: "pong"; t: number; serverTime: number }
  | { type: "incoming"; msgId: string; from: string; senderName: string; serverSentAt: number; live?: boolean; stream?: number }
  /** A live stream sent over /ctl is over (its frames all sent). */
  | { type: "streamEnd"; stream: number; msgId: string; truncated?: boolean }
  | { type: "latch"; by: string; with: string; on: boolean; rejected?: string }
  | { type: "error"; code: "unknown_msg" | "bad_auth" | "bad_request" | "forbidden" | "translation_failed"; message?: string }
  /**
   * Once, when a /ctl socket opens: what this relay can do. A relay that never says it can roll /tx to the
   * next utterance of a call gets a fresh socket per message, as before (an old relay would drop a rolled
   * start's frames, so the phone must know before it tries).
   */
  | { type: "hello"; caps: { txRoll?: boolean } };

/** Message ids become file names, so keep them to a safe alphabet. */
export const MSG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Parses a client→server control frame. Throws on anything malformed. */
export function parseControl(text: string): TxControl {
  const o = JSON.parse(text) as Record<string, unknown>;
  switch (o?.type) {
    case "start": {
      if (!isStr(o.msgId) || !isStr(o.from) || !isStr(o.to) || !isNum(o.clientPressAt))
        throw new Error("start: missing msgId/from/to/clientPressAt");
      if (!MSG_ID_RE.test(o.msgId)) throw new Error("start: invalid msgId");
      if (!CODECS.includes(o.codec as Codec)) throw new Error(`start: unsupported codec ${String(o.codec)}`);
      const s: StartControl = {
        type: "start",
        msgId: o.msgId,
        from: o.from,
        to: o.to,
        codec: o.codec as Codec,
        clientPressAt: o.clientPressAt,
      };
      if (isStr(o.senderName)) s.senderName = o.senderName;
      if (o.mode === "live" || o.mode === "message") s.mode = o.mode;
      return s;
    }
    case "end":
      return { type: "end" };
    case "ping":
      if (!isNum(o.t)) throw new Error("ping: missing t");
      return { type: "ping", t: o.t };
    case "here":
      if (typeof o.on !== "boolean") throw new Error("here: missing on");
      return o.streams === true ? { type: "here", on: o.on, streams: true } : { type: "here", on: o.on };
    case "latch":
      if (!isStr(o.with) || typeof o.on !== "boolean") throw new Error("latch: missing with/on");
      return { type: "latch", with: o.with, on: o.on };
    default:
      throw new Error(`unknown control type ${String(o?.type)}`);
  }
}
