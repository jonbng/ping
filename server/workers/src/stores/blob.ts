// D1 BLOB plumbing: the relay's DSP helpers hand back fresh Uint8Arrays, and D1 reads BLOBs as
// ArrayBuffer. Two tiny helpers so every store does the same conversion.

/** A stored BLOB, as bytes (null stays null). */
export function blobBytes(b: ArrayBuffer | null): Uint8Array | null {
  return b === null ? null : new Uint8Array(b);
}

/** Bytes ready to bind as a D1 BLOB parameter (an ArrayBuffer, since binds take buffers not views). */
export function asBlob(b: Uint8Array): ArrayBuffer {
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? (b.buffer as ArrayBuffer) : b.slice().buffer;
}
