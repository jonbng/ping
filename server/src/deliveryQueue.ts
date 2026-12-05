// Per-receiver FIFO delivery (spec §5.1 "Overlapping messages: queue").
// The receiver gets one message at a time. The next wake push goes out only when the current message
// is played or held (ack), 5 s after its end without an ack, or 30 s after delivery with no /rx connect.
// Nothing is delivered to a receiver while it is transmitting itself.

type Timer = unknown;

export type FinishReason = "played" | "held" | "undeliverable" | "connect_timeout" | "no_ack";

export interface DeliveryQueueOptions {
  deliver: (receiverId: string, msgId: string) => void;
  /** Called when the current message leaves the queue, with why. */
  onFinished?: (receiverId: string, msgId: string, reason: FinishReason) => void;
  log?: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (h: Timer) => void;
  endAckFallbackMs?: number;
  connectTimeoutMs?: number;
}

interface Current {
  msgId: string;
  connected: boolean;
  timer?: Timer;
}

export class DeliveryQueue {
  private readonly queues = new Map<string, string[]>();
  private readonly currents = new Map<string, Current>();
  // Count, not a flag: a fast re-press opens a new /tx before the previous socket's end is processed.
  private readonly transmitting = new Map<string, number>();
  private readonly receiverOf = new Map<string, string>();
  private readonly ended = new Set<string>();
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (h: Timer) => void;
  private readonly endAckFallbackMs: number;
  private readonly connectTimeoutMs: number;

  constructor(private readonly opts: DeliveryQueueOptions) {
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.endAckFallbackMs = opts.endAckFallbackMs ?? 5_000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
  }

  enqueue(receiverId: string, msgId: string): void {
    this.receiverOf.set(msgId, receiverId);
    const q = this.queues.get(receiverId) ?? [];
    q.push(msgId);
    this.queues.set(receiverId, q);
    this.pump(receiverId);
  }

  onRxConnected(receiverId: string, msgId: string): void {
    const cur = this.currents.get(receiverId);
    if (!cur || cur.msgId !== msgId || cur.connected) return;
    cur.connected = true;
    this.clearTimer(cur.timer);
    cur.timer = undefined;
    if (this.ended.has(msgId)) this.armEndFallback(receiverId, cur);
  }

  onMessageEnded(msgId: string): void {
    const receiverId = this.receiverOf.get(msgId);
    if (receiverId === undefined) return; // already finished (e.g. connect timeout): nothing to remember
    this.ended.add(msgId);
    const cur = this.currents.get(receiverId);
    if (cur?.msgId === msgId && cur.connected) this.armEndFallback(receiverId, cur);
  }

  onPlayed(receiverId: string, msgId: string): void {
    const cur = this.currents.get(receiverId);
    if (cur?.msgId !== msgId) return;
    this.finish(receiverId, "played");
  }

  /** The phone decided not to play it out loud (playback safety): it's done with it, like a played ack. */
  /** Returns whether it was the receiver's current message (anything else is ignored). */
  onHeld(receiverId: string, msgId: string): boolean {
    if (this.currents.get(receiverId)?.msgId !== msgId) return false;
    this.finish(receiverId, "held");
    return true;
  }

  /** The wake could not be sent at all (no registration, FCM error): don't make the queue wait 30 s. */
  onUndeliverable(receiverId: string, msgId: string): void {
    if (this.currents.get(receiverId)?.msgId === msgId) this.finish(receiverId, "undeliverable");
  }

  setTransmitting(deviceId: string, on: boolean): void {
    const n = (this.transmitting.get(deviceId) ?? 0) + (on ? 1 : -1);
    if (n > 0) this.transmitting.set(deviceId, n);
    else {
      this.transmitting.delete(deviceId);
      this.pump(deviceId);
    }
  }

  /** Messages the queue still holds state for (for leak tests). */
  trackedMessageCount(): number {
    return this.receiverOf.size + [...this.ended].filter((m) => !this.receiverOf.has(m)).length;
  }

  current(receiverId: string): string | undefined {
    return this.currents.get(receiverId)?.msgId;
  }

  pending(receiverId: string): string[] {
    return [...(this.queues.get(receiverId) ?? [])];
  }

  private armEndFallback(receiverId: string, cur: Current) {
    this.clearTimer(cur.timer);
    cur.timer = this.setTimer(() => this.finish(receiverId, "no_ack"), this.endAckFallbackMs);
  }

  private finish(receiverId: string, reason: FinishReason) {
    const cur = this.currents.get(receiverId);
    if (!cur) return;
    this.clearTimer(cur.timer);
    this.currents.delete(receiverId);
    this.receiverOf.delete(cur.msgId);
    this.ended.delete(cur.msgId);
    this.pump(receiverId);
    // After pump(): a throwing observer must never stall the queue or escape a timer.
    try {
      this.opts.onFinished?.(receiverId, cur.msgId, reason);
    } catch (e) {
      (this.opts.log ?? console.log)(`[queue] onFinished FAILED ${e}`);
    }
  }

  private pump(receiverId: string) {
    if (this.currents.has(receiverId) || this.transmitting.has(receiverId)) return;
    const q = this.queues.get(receiverId);
    const next = q?.shift();
    if (next === undefined) return;
    if (q!.length === 0) this.queues.delete(receiverId);
    const cur: Current = { msgId: next, connected: false };
    // Push lost / receiver never shows up: give up on this one so the queue doesn't stall.
    cur.timer = this.setTimer(() => this.finish(receiverId, "connect_timeout"), this.connectTimeoutMs);
    this.currents.set(receiverId, cur);
    this.opts.deliver(receiverId, next);
  }
}
