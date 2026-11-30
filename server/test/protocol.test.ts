import { describe, expect, test } from "bun:test";
import { decodeFrame, encodeFrame, FRAME_HEADER_BYTES, parseControl } from "../src/protocol";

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
