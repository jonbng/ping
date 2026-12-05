// Portable base64 (src/base64.ts): no Buffer, identical under Bun and workerd.
import { expect, test } from "bun:test";
import { bytesToBase64, bytesToBase64Url } from "../src/base64";

test("bytesToBase64 round-trips against Buffer, including 4 KB inputs", () => {
  for (const size of [0, 1, 2, 3, 1024, 4096]) {
    const bytes = crypto.getRandomValues(new Uint8Array(size));
    expect(Buffer.from(bytesToBase64(bytes), "base64")).toEqual(Buffer.from(bytes));
  }
  expect(bytesToBase64(new Uint8Array([104, 105]))).toBe("aGk=");
});

test("bytesToBase64Url uses the URL alphabet (62 → -, 63 → _)", () => {
  // 0xfb 0xff 0xbf is "+/+/" in standard base64: every alphabet edge case in three bytes.
  expect(bytesToBase64(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe("+/+/");
  expect(bytesToBase64Url(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe("-_-_");
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  expect(Buffer.from(bytesToBase64Url(bytes), "base64url")).toEqual(Buffer.from(bytes));
});
