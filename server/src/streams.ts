// Stream numbers for live audio sent over a receiver's control socket (live talk spec §6.2).
//
// Numbers are scoped per receiving device: whoever hosts a device's /ctl socket — this relay today, that
// user's Durable Object tomorrow — can hand these out on its own, with no relay-global counter to keep in
// sync. Monotonic per device, so a number is never reused while an earlier stream to that device might still
// be in flight, even across reconnects of the relay.
export class StreamNumbers {
  private readonly lastByDevice = new Map<string, number>();

  /** The number for the next live stream to [deviceId] (u32, wrapping). */
  next(deviceId: string): number {
    const n = ((this.lastByDevice.get(deviceId) ?? 0) + 1) >>> 0;
    this.lastByDevice.set(deviceId, n);
    return n;
  }
}
