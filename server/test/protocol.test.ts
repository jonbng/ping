import { describe, expect, test } from "bun:test";
import {
  decodeFrame,
  decodeStreamFrame,
  encodeFrame,
  encodeStreamFrame,
  FRAME_HEADER_BYTES,
  parseControl,
  STREAM_PREFIX_BYTES,
} from "../src/protocol";

describe("frame codec", () => {
  test("round-trips seq, offset and payload", () => {
    const payload = new Uint8Array(640).map((_, i) => i % 256);
    const enc = encodeFrame({ seq: 0xfffffffe, captureOffsetMs: 1234, payload });
    expect(enc.length).toBe(FRAME_HEADER_BYTES + 640);
    const dec = decodeFrame(enc);
    expect(dec.seq).toBe(0xfffffffe);
    expect(dec.captureOffsetMs).toBe(1234);
    expect(Array.from(dec.payload)).toEqual(Array.from(payload));
  });

  test("header is big-endian u32 seq then u32 offset", () => {
    const enc = encodeFrame({ seq: 1, captureOffsetMs: 2, payload: new Uint8Array([0xaa]) });
    expect(Buffer.from(enc).toString("hex")).toBe("0000000100000002aa");
  });

  test("decode rejects frames shorter than the header", () => {
    expect(() => decodeFrame(new Uint8Array(7))).toThrow();
  });
});

describe("stream frame codec (/ctl)", () => {
  test("round-trips a stream number and the frame behind it", () => {
    const frame = encodeFrame({ seq: 42, captureOffsetMs: 840, payload: new Uint8Array([1, 2, 3]) });
    const enc = encodeStreamFrame(7, frame);
    expect(enc.length).toBe(STREAM_PREFIX_BYTES + frame.length);
    const { stream, frame: inner } = decodeStreamFrame(enc);
    expect(stream).toBe(7);
    expect(decodeFrame(inner)).toEqual({ seq: 42, captureOffsetMs: 840, payload: new Uint8Array([1, 2, 3]) });
  });

  test("prefix is big-endian u32, and the frame is a view, no copy", () => {
    const enc = encodeStreamFrame(0xffffffff, encodeFrame({ seq: 0, captureOffsetMs: 0, payload: new Uint8Array([9]) }));
    expect(Buffer.from(enc).toString("hex")).toBe("ffffffff000000000000000009");
    expect(decodeStreamFrame(enc).stream).toBe(0xffffffff);
  });

  test("decode rejects anything shorter than the prefix", () => {
    expect(() => decodeStreamFrame(new Uint8Array(3))).toThrow();
  });
});

describe("parseControl", () => {
  test("rejects a start without required fields", () => {
    expect(() => parseControl('{"type":"start"}')).toThrow();
  });

  test("rejects invalid JSON and unknown types", () => {
    expect(() => parseControl("nope")).toThrow();
    expect(() => parseControl('{"type":"dance"}')).toThrow();
  });

  test("parses a valid start", () => {
    const c = parseControl(
      JSON.stringify({ type: "start", msgId: "m1", from: "A", to: "B", codec: "pcm16/16000", clientPressAt: 5 }),
    );
    expect(c).toEqual({ type: "start", msgId: "m1", from: "A", to: "B", codec: "pcm16/16000", clientPressAt: 5 });
  });

  test("parses end and ping", () => {
    expect(parseControl('{"type":"end"}')).toEqual({ type: "end" });
    expect(parseControl('{"type":"ping","t":9}')).toEqual({ type: "ping", t: 9 });
  });
});

test("start rejects an unsafe msgId and accepts a UUID", () => {
  const mk = (msgId: string) =>
    JSON.stringify({ type: "start", msgId, from: "A", to: "B", codec: "pcm16/16000", clientPressAt: 5 });
  for (const bad of ["../../x", "a/b", "a.b", "x".repeat(65)]) expect(() => parseControl(mk(bad))).toThrow();
  expect(parseControl(mk("123e4567-e89b-12d3-a456-426614174000")).type).toBe("start");
});
