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

export type StartControl = {
  type: "start";
  msgId: string;
  from: string;
  to: string;
  codec: Codec;
  clientPressAt: number;
  senderName?: string;
};

export type TxControl = StartControl | { type: "end" } | { type: "ping"; t: number };

export type ServerControl =
  | { type: "end"; truncated?: boolean }
  | { type: "pong"; t: number; serverTime: number }
  | { type: "incoming"; msgId: string; from: string; senderName: string; serverSentAt: number }
  | { type: "error"; code: "unknown_msg" | "bad_auth" | "bad_request" | "forbidden"; message?: string };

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
      return s;
    }
    case "end":
      return { type: "end" };
    case "ping":
      if (!isNum(o.t)) throw new Error("ping: missing t");
      return { type: "ping", t: o.t };
    default:
      throw new Error(`unknown control type ${String(o?.type)}`);
  }
}
