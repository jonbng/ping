// In-memory buffer per message: replay from frame 0, then live fan-out (spec §5.1).
import type { Codec } from "./protocol";

export interface StoredMessage {
  msgId: string;
  from: string;
  to: string;
  senderName: string;
  codec: Codec;
  startedAt: number;
  endedAt?: number;
  truncated?: boolean;
  frames: Uint8Array[]; // encoded frames, as received
}

export interface Subscriber {
  onFrame(encoded: Uint8Array): void;
  onEnd(truncated: boolean): void;
}

export interface MessageStoreOptions {
  now?: () => number;
  retentionMs?: number;
  waitForStartMs?: number;
}

export class ForbiddenError extends Error {
  constructor() {
    super("forbidden");
    this.name = "ForbiddenError";
  }
}

export class MessageStore {
  private readonly messages = new Map<string, StoredMessage>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly waitForStartMs: number;

  constructor(opts: MessageStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.retentionMs = opts.retentionMs ?? 600_000;
    this.waitForStartMs = opts.waitForStartMs ?? 5_000;
  }

  start(m: Omit<StoredMessage, "frames" | "endedAt" | "truncated">): StoredMessage {
    if (this.messages.has(m.msgId)) throw new Error(`duplicate msgId ${m.msgId}`);
    const msg: StoredMessage = { ...m, frames: [] };
    this.messages.set(m.msgId, msg);
    const waiting = this.waiters.get(m.msgId);
    this.waiters.delete(m.msgId);
    waiting?.forEach((wake) => wake());
    return msg;
  }

  append(msgId: string, encoded: Uint8Array): void {
    const msg = this.messages.get(msgId);
    if (!msg || msg.endedAt !== undefined) return; // late frames after end are dropped
    msg.frames.push(encoded);
    this.subscribers.get(msgId)?.forEach((s) => s.onFrame(encoded));
  }

  end(msgId: string, truncated = false): void {
    const msg = this.messages.get(msgId);
    if (!msg || msg.endedAt !== undefined) return;
    msg.endedAt = this.now();
    if (truncated) msg.truncated = true;
    const subs = this.subscribers.get(msgId);
    this.subscribers.delete(msgId);
    subs?.forEach((s) => s.onEnd(truncated));
  }

  get(msgId: string): StoredMessage | undefined {
    return this.messages.get(msgId);
  }

  /** Replays all buffered frames, then streams live. Resolves to an unsubscribe function. */
  async subscribe(msgId: string, s: Subscriber, allow?: (m: StoredMessage) => boolean): Promise<() => void> {
    if (!this.messages.has(msgId)) await this.waitForStart(msgId);
    const msg = this.messages.get(msgId)!;
    if (allow && !allow(msg)) throw new ForbiddenError();
    for (const fr of msg.frames) s.onFrame(fr);
    if (msg.endedAt !== undefined) {
      s.onEnd(msg.truncated ?? false);
      return () => {};
    }
    let set = this.subscribers.get(msgId);
    if (!set) this.subscribers.set(msgId, (set = new Set()));
    set.add(s);
    return () => set.delete(s);
  }

  subscriberCount(msgId: string): number {
    return this.subscribers.get(msgId)?.size ?? 0;
  }

  sweep(): void {
    const t = this.now();
    for (const [id, m] of this.messages) {
      if (m.endedAt !== undefined && t - m.endedAt > this.retentionMs) this.messages.delete(id);
    }
  }

  private waitForStart(msgId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = this.waiters.get(msgId);
        const rest = list?.filter((w) => w !== wake) ?? [];
        if (rest.length) this.waiters.set(msgId, rest);
        else this.waiters.delete(msgId);
        reject(new Error("unknown_msg"));
      }, this.waitForStartMs);
      const list = this.waiters.get(msgId) ?? [];
      list.push(wake);
      this.waiters.set(msgId, list);
    });
  }
}
