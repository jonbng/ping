// Portable hashing: WebCrypto only — no node:crypto, no Bun.CryptoHasher — so the same code runs under
// Bun and inside Durable Objects.

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time equality for short secrets (x-ping-secret). node:crypto's timingSafeEqual throws on
 * unequal lengths, which workers doesn't have; the length check stays honest either way (an attacker
 * can measure the length of their own input regardless).
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
