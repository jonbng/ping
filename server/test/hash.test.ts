// Portable hashing (src/hash.ts): WebCrypto only, so the same code runs under Bun and in Durable Objects.
import { expect, test } from "bun:test";
import { constantTimeEqual, sha256Hex } from "../src/hash";

test("sha256Hex matches known digests", async () => {
  expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("constantTimeEqual: equal buffers pass; length and byte mismatches fail", () => {
  const a = new Uint8Array([1, 2, 3]);
  expect(constantTimeEqual(a, new Uint8Array([1, 2, 3]))).toBe(true);
  expect(constantTimeEqual(a, a)).toBe(true);
  expect(constantTimeEqual(a, new Uint8Array([1, 2]))).toBe(false);
  expect(constantTimeEqual(a, new Uint8Array([1, 2, 3, 4]))).toBe(false);
  expect(constantTimeEqual(a, new Uint8Array([1, 2, 4]))).toBe(false);
});
