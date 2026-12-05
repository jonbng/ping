// Who is "here" (live talk spec §5.1, §6.1): a device is here while its native /ctl socket is attached, it said
// {type:"here", on:true}, and it pinged within timeoutMs. The same socket is how live audio reaches it (§6.2).
import type { ServerControl } from "./protocol";

type Timer = unknown;

export interface PresenceOptions {
  /** Called when a device's here-ness changes. */
  onChange(deviceId: string, here: boolean): void;
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (h: Timer) => void;
}

export interface ControlSink {
  send(m: ServerControl | Record<string, unknown>): void;
  /** Binary: live audio frames (live talk: streams over /ctl). */
  sendBytes?(b: Uint8Array): void;
}

interface Entry {
  sink: ControlSink;
  on: boolean;
  /** The app takes live audio over this socket. */
  streams: boolean;
  timer?: Timer;
}

export class Presence {
  private readonly entries = new Map<string, Entry>();
  private readonly timeoutMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (h: Timer) => void;

  constructor(private readonly opts: PresenceOptions) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** A /ctl socket opened. The newest socket wins; it starts as not here until it says so. Returns detach. */
  attach(deviceId: string, sink: ControlSink): () => void {
    const old = this.entries.get(deviceId);
    if (old) this.clearTimer(old.timer);
    const e: Entry = { sink, on: false, streams: false };
    this.entries.set(deviceId, e);
    if (old?.on) this.opts.onChange(deviceId, false);
    return () => {
      if (this.entries.get(deviceId) !== e) return;
      this.clearTimer(e.timer);
      this.entries.delete(deviceId);
      if (e.on) this.opts.onChange(deviceId, false);
    };
  }

  /** {type:"here"} from the device's current socket. */
  set(deviceId: string, sink: ControlSink, on: boolean, streams = false): void {
    const e = this.entries.get(deviceId);
    if (!e || e.sink !== sink) return;
    e.streams = streams;
    if (on) this.arm(deviceId, e);
    else this.clearTimer(e.timer);
    if (e.on === on) return;
    e.on = on;
    this.opts.onChange(deviceId, on);
  }

  /** Any ping (or other traffic) on the device's socket keeps it here. */
  ping(deviceId: string, sink: ControlSink): void {
    const e = this.entries.get(deviceId);
    if (e && e.sink === sink && e.on) this.arm(deviceId, e);
  }

  isHere(deviceId: string): boolean {
    return this.entries.get(deviceId)?.on === true;
  }

  /** Here, and takes live audio over its control socket. */
  canStream(deviceId: string): boolean {
    const e = this.entries.get(deviceId);
    return e?.on === true && e.streams && !!e.sink.sendBytes;
  }

  /** Binary over the device's control socket. False if it has none (or it can't take bytes). */
  sendBytes(deviceId: string, b: Uint8Array): boolean {
    const e = this.entries.get(deviceId);
    if (!e?.sink.sendBytes) return false;
    try {
      e.sink.sendBytes(b);
      return true;
    } catch {
      return false;
    }
  }

  /** Sends over the device's control socket, if it has one (here or not). */
  send(deviceId: string, m: ServerControl | Record<string, unknown>): boolean {
    const e = this.entries.get(deviceId);
    if (!e) return false;
    try {
      e.sink.send(m);
      return true;
    } catch {
      return false;
    }
  }

  private arm(deviceId: string, e: Entry) {
    this.clearTimer(e.timer);
    e.timer = this.setTimer(() => {
      if (this.entries.get(deviceId) !== e || !e.on) return;
      e.on = false;
      this.opts.onChange(deviceId, false);
    }, this.timeoutMs);
  }
}
