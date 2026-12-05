import { expect, test } from "bun:test";
import { ApiError } from "../api/client";
import { isRetryableBootError } from "./retry";

test("network failures (fetch TypeError) are retried", () => {
  expect(isRetryableBootError(new TypeError("Network request failed"))).toBe(true);
  // expo/fetch (the global fetch under Expo) rejects with a FetchError instead.
  expect(isRetryableBootError(new Error("fetch failed: Unable to resolve host"))).toBe(true);
});

test("relay HTTP errors are not retried", () => {
  expect(isRetryableBootError(new ApiError(403, "forbidden"))).toBe(false);
  expect(isRetryableBootError(new ApiError(500, "unknown"))).toBe(false);
});

test("native configure rejections and other errors are not retried", () => {
  const coded = Object.assign(new Error("not configured"), { code: "E_CONFIG" });
  expect(isRetryableBootError(coded)).toBe(false);
  expect(isRetryableBootError("weird")).toBe(false);
});
