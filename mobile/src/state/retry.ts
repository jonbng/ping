import { ApiError } from "../api/client";

/**
 * True when a boot failure is worth retrying: the relay couldn't be reached at all
 * (fetch rejects with a TypeError, e.g. "Network request failed"). An HTTP status from the relay
 * (403 bad secret, 5xx, …) or a native `configure` rejection is not retried.
 */
export function isRetryableBootError(e: unknown): boolean {
  if (e instanceof ApiError) return false;
  return e instanceof TypeError;
}
