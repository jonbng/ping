import { ApiError, isNetworkError } from "../api/client";

/**
 * True when a boot failure is worth retrying: the relay couldn't be reached at all
 * (see isNetworkError). An HTTP status from the relay
 * (403 bad secret, 5xx, …) or a native `configure` rejection is not retried.
 */
export function isRetryableBootError(e: unknown): boolean {
  if (e instanceof ApiError) return false;
  return isNetworkError(e);
}
