// RelayUser — the per-user Durable Object (workers-relay design §6.1, plan Task 6).
//
// Owns this user's /ctl and /events sockets (hibernating: the isolate can die between messages,
// the sockets stay), presence with an alarm backstop, the delivery queue (DeliveryQueue with
// snapshot/restore: timers that survive eviction), the missed/held bookkeeping, wake routing
// (warm ctl → FCM), and the user's /tx socket for a whole call — rolled starts, the frame stash
// while a start is in flight, and the idle alarm. Stream numbers are assigned here and persisted
// (live-ctl handoff #2). The pair path (buffers, /rx, live forwarding, latch state) is RelayPair's.
//
// Live-ctl handoff invariants kept here: hello caps on EVERY (re)connect (#4); incoming → frames →
// streamEnd all traverse this one object on the receiver's ctl socket, in order (#1); stream
// numbers never reuse across eviction (#2); the tx idle timer arms only while a message is in
// flight (#3). A phone that is here is woken on its ctl socket. A listed socket is not proof of
// that: the edge keeps the TCP connection after the app is gone, and ws.send still succeeds.
// The VPS saw that drop and then pushed. A phone that is not here gets FCM even if the write
// succeeded. iOS still needs APNs; this worker has no APNs sender.
import { DurableObject } from "cloudflare:workers";
import { DeliveryQueue, type QueueSnapshot, type FinishReason } from "../../../src/deliveryQueue";
import type { ServerEvent } from "../../../src/events";
import { parseControl, type ServerControl } from "../../../src/protocol";
import { Presence, type ControlSink } from "../../../src/presence";
import { FcmSender, parseServiceAccount } from "../../../src/push/fcm";
import type { WakeResult } from "../../../src/push/router";
import { D1MessageLog } from "../stores/d1Messages";
import { D1Registry } from "../stores/d1Registry";
import { D1UserStore } from "../stores/d1Users";
import type { Env } from "../index";

const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);

type CtlAttachment = { kind: "ctl"; deviceId: string; here: boolean; streams: boolean; lastSeen: number; gen?: number };
type EventsAttachment = { kind: "events"; deviceId: string };
type TxAttachment = { kind: "tx"; deviceId: string; msgId?: string; ended?: boolean; starting?: boolean; lastFrameAt: number };

/** The missed/held bookkeeping the Bun relay kept beside its queue (server.ts), persisted as one blob. */
interface UserBookkeeping {
  missedCandidates: string[];
  grace: [string, number][]; // msgId → dueAt of the missed-grace timer
  heldIds: string[];
}

const HELD_IDS_CAP = 1000;
const STASH_CAP = 250;
/** One live-forward RPC carries at most this many 20 ms frames (160 ms). Larger bursts yield between RPCs. */
const TX_BATCH_FRAMES = 8;

/**
 * Frames waiting to be forwarded for one in-flight message. The mic socket only pushes; a single
 * pump drains, so a slow pair RPC cannot hold up the next frame (that was the live-audio chop:
 * each frame awaited two Durable Object hops inside webSocketMessage, the player underran, and
 * the saved recording was still complete because every frame was stored).
 */
interface TxQueue {
  to: string;
  frames: Uint8Array[];
  job?: Promise<void>;
  /** endTx: send what's left and stop. No further frames will arrive. */
  closed: boolean;
  wake?: () => void;
}

export class RelayUser extends DurableObject<Env> {
  private init?: Promise<void>;
  private queue!: DeliveryQueue;
  private presence!: Presence;
  private book!: UserBookkeeping;
  /** Live streams arriving at this user, msgId → sender: presence loss falls each back to cold. */
  private liveStreams = new Map<string, string>();
  /** The per-device stream counter, persisted: a fresh DO must never reuse a live number. */
  private streamCount = 0;
  private registryCache = new Map<string, { platform: "android" | "ios"; token: string } | undefined>();
  private fcm?: FcmSender;
  private ctlDetaches = new Map<string, () => void>();
  /** Monotonic per connection. The highest gen is the socket presence and live audio use. */
  private ctlGen = 0;
  /** One sink per device, stable across messages: Presence matches sinks by identity. */
  private ctlSinks = new Map<string, ControlSink>();
  /** Per-socket frames stashed while that socket's "start" is in flight (presses are separate). */
  private txStash = new Map<WebSocket, { msgId: string; to: string; bytes: Uint8Array[]; end?: boolean }>();
  /** msgId → receiver, for the append/idle path. */
  /** msgId → where it's going and the socket that carries it (per-press, several may be live). */
  private txTo = new Map<string, { to: string; ws: WebSocket }>();
  /** Per message: the mic socket enqueues, one pump forwards in order. */
  private txQueues = new Map<string, TxQueue>();
  /**
   * Idle deadline for the press in flight. Set synchronously on each frame, before the storage
   * put. maybeAlarm cannot push a deadline later, so an alarm already queued for the previous
   * window re-reads this instead of truncating a sender whose frame has already arrived.
   */
  private txIdleLive?: { msgId: string; dueAt: number };
  private nextAlarm?: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (env.FCM_SERVICE_ACCOUNT) {
      try {
        this.fcm = new FcmSender({ serviceAccount: parseServiceAccount(env.FCM_SERVICE_ACCOUNT) });
      } catch {
        // Bad key: warm wakes still work, cold wakes report via none (the Bun relay logs this at
        // boot; a DO has no boot line, so wake results carry the failure instead).
      }
    }
  }

  // ─── wake: rebuild the in-memory model exactly once per instance ───────────────────────────

  private ensure(): Promise<void> {
    return (this.init ??= this.initialize());
  }

  private async initialize(): Promise<void> {
    const env = this.env;
    const log = (line: string) => console.log(line);
    const setTimer = (fn: () => void, ms: number) => {
      const h = setTimeout(fn, Math.max(0, ms));
      this.maybeAlarm(Date.now() + ms);
      return h;
    };
    const clearTimer = (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>);

    const snap = await this.ctx.storage.get<QueueSnapshot>("queue");
    this.book = (await this.ctx.storage.get<UserBookkeeping>("book")) ?? { missedCandidates: [], grace: [], heldIds: [] };
    this.streamCount = (await this.ctx.storage.get<number>("streamNo")) ?? 0;
    // A press in flight when we were evicted: the pair still needs its end (the socket is gone,
    // endTx handles a missing ws; the alarm's idle path ends it truncated).
    const tx = await this.ctx.storage.get<{ msgId: string; to: string }>("tx");
    if (tx) {
      const ws = [...this.ctx.getWebSockets("tx")].find((w) => (w.deserializeAttachment() as TxAttachment).msgId === tx.msgId);
      if (ws) this.txTo.set(tx.msgId, { to: tx.to, ws });
    }

    // The queue: the Bun relay's delivery semantics, restored from its snapshot if we were evicted.
    this.queue = new DeliveryQueue({
      log,
      setTimer,
      clearTimer,
      now: Date.now,
      endAckFallbackMs: num(env.END_ACK_FALLBACK_MS, 5_000),
      connectTimeoutMs: num(env.CONNECT_TIMEOUT_MS, 30_000),
      deliver: (receiverId, msgId) => {
        this.ctx.waitUntil(
          this.wake(receiverId, msgId).then(
            (r) => {
              this.ctx.waitUntil(
                this.env.TELEMETRY_DO.get(this.env.TELEMETRY_DO.idFromName("global"))
                  .server(msgId, { pushSent: r.sentAt, pushVia: r.via })
                  .catch(() => {}),
              );
              const failed = r.via === "none" || (r.status !== undefined && (r.status < 200 || r.status >= 300));
              if (failed) this.queue.onUndeliverable(receiverId, msgId);
              log(`[wake] ${msgId} → ${receiverId} via=${r.via}${r.status ? ` status=${r.status}` : ""}${r.error ? ` error=${r.error}` : ""}`);
            },
            (e) => {
              log(`[wake] ${msgId} → ${receiverId} FAILED ${e}`);
              this.queue.onUndeliverable(receiverId, msgId);
            },
          ),
        );
      },
      onFinished: (receiverId, msgId, reason) => this.onFinished(receiverId, msgId, reason),
    });
    if (snap) this.queue.restore(snap);

    // Presence: rebuilt from the hibernating ctl sockets; here-ness and lastSeen ride attachments.
    const presenceTimeoutMs = num(env.PRESENCE_TIMEOUT_MS, 10_000);
    this.presence = new Presence({
      timeoutMs: presenceTimeoutMs,
      setTimer,
      clearTimer,
      onChange: (id, here) => this.onPresenceChange(id, here),
    });
    const now = Date.now();
    // A reconnect can overlap the old socket. Only the newest one is presence; an old socket's
    // close or a stale lastSeen must not clear the user. Sockets from before gen existed count as 0.
    let best: { ws: WebSocket; a: CtlAttachment } | undefined;
    for (const ws of this.ctx.getWebSockets("ctl")) {
      const a = ws.deserializeAttachment() as CtlAttachment;
      const gen = a.gen ?? 0;
      if (gen > this.ctlGen) this.ctlGen = gen;
      if (!best || gen >= (best.a.gen ?? 0)) best = { ws, a };
    }
    if (best) {
      const { ws, a } = best;
      const sink = this.sinkFor(ws);
      this.ctlSinks.set(a.deviceId, sink);
      this.ctlDetaches.set(a.deviceId, this.presence.attach(a.deviceId, sink));
      if (a.here) {
        const stale = now - a.lastSeen > presenceTimeoutMs;
        this.presence.set(a.deviceId, sink, !stale, a.streams);
        if (!stale) {
          // Re-arm the entry's timeout with what's left of it.
          setTimer(() => {
            if (this.presence.isHere(a.deviceId)) this.checkPresenceStale(a.deviceId, presenceTimeoutMs);
          }, presenceTimeoutMs - (now - a.lastSeen));
        }
      }
    }

    // Grace timers that survived an eviction re-arm with their remaining time.
    for (const [msgId, dueAt] of this.book.grace) setTimer(() => void this.graceFired(msgId), Math.max(0, dueAt - now));
  }

  private checkPresenceStale(deviceId: string, timeoutMs: number): void {
    this.demoteIfStale(deviceId, timeoutMs);
  }

  /** The ctl socket live audio, pings, and presence follow. Highest gen wins; ties take the last. */
  private currentCtl(): WebSocket | undefined {
    let best: WebSocket | undefined;
    let gen = -1;
    for (const ws of this.ctx.getWebSockets("ctl")) {
      const a = ws.deserializeAttachment() as CtlAttachment;
      const g = a.gen ?? 0;
      if (g >= gen) {
        gen = g;
        best = ws;
      }
    }
    return best;
  }

  /** The sink writes go through ctlSend/ctlBytes so everything on the ctl socket stays ordered. */
  private sinkFor(ws: WebSocket): ControlSink {
    return {
      send: (m) => ws.send(JSON.stringify(m)),
      sendBytes: (b) => ws.send(b),
    };
  }

  // ─── the alarm backstop ────────────────────────────────────────────────────────────────────

  /** The DO's single alarm tracks the earliest deadline across every armed timer. */
  private maybeAlarm(dueAt: number): void {
    if (this.nextAlarm === undefined || dueAt < this.nextAlarm) {
      this.nextAlarm = dueAt;
      void this.ctx.storage.setAlarm(dueAt).catch(() => {});
    }
  }

  async alarm(): Promise<void> {
    await this.ensure();
    // In-memory timers fire on their own while warm. Evicted: ensure() rebuilt them with their
    // remaining time. Fire what is already due directly, then RE-ARM whatever is left -- a pending
    // txIdle or grace deadline that is not yet due must never be dropped by a passing alarm.
    const now = Date.now();
    this.nextAlarm = undefined;
    for (const [msgId, dueAt] of [...this.book.grace]) {
      if (dueAt <= now) void this.graceFired(msgId);
      else this.maybeAlarm(dueAt);
    }
    await this.fireTxIdleIfDue();
    this.expireStaleHere();
  }

  /**
   * A ctl socket on this edge outlives the process. "Here" is the last ping, not the socket
   * still being listed. The in-memory timer dies if the object hibernates; the alarm and isHere()
   * re-check the timestamp the socket itself stores.
   */
  private expireStaleHere(): void {
    const ws = this.currentCtl();
    if (!ws) return;
    const a = ws.deserializeAttachment() as CtlAttachment;
    if (a.kind !== "ctl") return;
    this.demoteIfStale(a.deviceId, num(this.env.PRESENCE_TIMEOUT_MS, 10_000));
  }

  /**
   * Presence.set ignores a sink it does not already hold. sinkFor() builds a new object, so a
   * demotion has to use the sink attach() stored or the phone stays "here" with a dead socket.
   */
  private demoteIfStale(deviceId: string, timeoutMs: number): void {
    const ws = this.currentCtl();
    if (!ws || !this.presence.isHere(deviceId)) return;
    const a = ws.deserializeAttachment() as CtlAttachment;
    if (a.kind !== "ctl" || a.deviceId !== deviceId || Date.now() - a.lastSeen <= timeoutMs) return;
    const sink = this.ctlSinks.get(deviceId);
    if (sink) this.presence.set(deviceId, sink, false);
  }

  /**
   * Storage can still hold the previous window: the put is not on the mic path, and this read
   * yields. While the object is warm, txIdleLive is the deadline a frame just set.
   */
  private async fireTxIdleIfDue(): Promise<void> {
    const stored = await this.ctx.storage.get<{ msgId: string; dueAt: number }>("txIdle");
    const idle = this.effectiveTxIdle(stored);
    if (!idle) return;
    if (idle.dueAt > Date.now()) {
      this.maybeAlarm(idle.dueAt);
      return;
    }
    // A frame during the read moved the window. Do not truncate that sender.
    const moved = this.txIdleLive;
    if (moved && moved.dueAt > Date.now()) {
      this.maybeAlarm(moved.dueAt);
      return;
    }
    const msgId = moved?.msgId ?? idle.msgId;
    if (this.txIdleLive?.msgId === msgId) this.txIdleLive = undefined;
    await this.ctx.storage.delete("txIdle");
    const kept = this.txIdleLive;
    if (kept && kept.dueAt > Date.now()) {
      void this.ctx.storage.put("txIdle", kept).catch(() => {});
      this.maybeAlarm(kept.dueAt);
      return;
    }
    await this.endTx(msgId, true);
  }

  /** The later deadline wins for one message. A different in-memory message is the live press. */
  private effectiveTxIdle(
    stored: { msgId: string; dueAt: number } | undefined,
  ): { msgId: string; dueAt: number } | undefined {
    const live = this.txIdleLive;
    if (live && stored && live.msgId === stored.msgId) return live.dueAt >= stored.dueAt ? live : stored;
    return live ?? stored;
  }

  // ─── persistence ───────────────────────────────────────────────────────────────────────────

  private async persist(): Promise<void> {
    await Promise.all([this.ctx.storage.put("queue", this.queue.snapshot()), this.ctx.storage.put("book", this.book)]);
  }

  // ─── sockets ──────────────────────────────────────────────────────────────────────────────

  async fetch(req: Request): Promise<Response> {
    await this.ensure();
    const url = new URL(req.url);
    const deviceId = url.searchParams.get("deviceId") ?? this.userId();
    if (deviceId !== this.userId()) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (req.headers.get("Upgrade") !== "websocket") return Response.json({ error: "not_found" }, { status: 404 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (url.pathname === "/ctl") {
      const gen = ++this.ctlGen;
      const a: CtlAttachment = { kind: "ctl", deviceId, here: false, streams: false, lastSeen: Date.now(), gen };
      this.ctx.acceptWebSocket(server, ["ctl"]);
      server.serializeAttachment(a);
      // What this relay can do, before the phone tries any of it — on EVERY (re)connect (handoff #4).
      server.send(JSON.stringify({ type: "hello", caps: { txRoll: true } } satisfies ServerControl));
      const sink = this.sinkFor(server);
      this.ctlSinks.set(deviceId, sink);
      this.ctlDetaches.set(deviceId, this.presence.attach(deviceId, sink));
    } else if (url.pathname === "/events") {
      this.ctx.acceptWebSocket(server, ["events"]);
      server.serializeAttachment({ kind: "events", deviceId } satisfies EventsAttachment);
    } else if (url.pathname === "/tx") {
      this.ctx.acceptWebSocket(server, ["tx"]);
      server.serializeAttachment({ kind: "tx", deviceId, lastFrameAt: Date.now() } satisfies TxAttachment);
    } else {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: ArrayBuffer | string): Promise<void> {
    await this.ensure();
    const a = ws.deserializeAttachment() as CtlAttachment | EventsAttachment | TxAttachment;
    if (a.kind === "events") return;
    if (typeof raw !== "string") {
      // Binary on a ctl socket is inbound live audio — the PairDO sends it, never the phone.
      // Queue and return. Awaiting the forward here delivered live audio slower than the mic.
      if (a.kind === "tx") this.onTxFrame(ws, a, new Uint8Array(raw));
      return;
    }
    let c;
    try {
      c = parseControl(raw);
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", code: "bad_request", message: String(e) } satisfies ServerControl));
      return;
    }
    // A socket this reconnect replaced must not clear presence or answer pings.
    if (a.kind === "ctl") {
      if (ws !== this.currentCtl()) return;
      return await this.onCtlControl(a, c);
    }
    return await this.onTxControl(ws, a, c);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.ensure();
    const a = ws.deserializeAttachment() as CtlAttachment | EventsAttachment | TxAttachment;
    if (a.kind === "ctl") {
      // Newest-socket-wins. The detach handle is per device, so the old socket's close would
      // otherwise drop the new presence. A newer socket still in the list means this one is stale.
      // If this socket was already removed, an older leftover must not keep the user here.
      const current = this.currentCtl();
      if (current && current !== ws && ((current.deserializeAttachment() as CtlAttachment).gen ?? 0) > (a.gen ?? 0)) return;
      this.ctlDetaches.get(a.deviceId)?.();
      this.ctlDetaches.delete(a.deviceId);
      this.ctlSinks.delete(a.deviceId);
    } else if (a.kind === "tx") {
      // A close mid-message ends it as truncated (endTx also releases the transmitting hold).
      if (a.msgId && !a.ended) await this.endTx(a.msgId, true);
      else if (a.msgId || a.starting) {
        this.queue.setTransmitting(a.deviceId, false);
        await this.persist();
      }
    }
  }

  private sendToKind(kind: "ctl" | "tx", m: ServerControl): void {
    for (const ws of this.ctx.getWebSockets(kind)) ws.send(JSON.stringify(m));
  }

  // ─── /ctl ──────────────────────────────────────────────────────────────────────────────────

  private async onCtlControl(a: CtlAttachment, c: ReturnType<typeof parseControl>): Promise<void> {
    const deviceId = a.deviceId;
    // Any traffic on the ctl socket keeps the user here; ping/here/latch all count. The sink is
    // stable per device, so presence.ping matches the entry and re-arms its timer.
    this.markCtlSeen(deviceId);
    const sink = this.ctlSinks.get(deviceId);
    if (sink) this.presence.ping(deviceId, sink);
    if (c.type === "ping") return void this.ctlSend({ type: "pong", t: c.t, serverTime: Date.now() });
    if (c.type === "here") {
      this.markCtl(deviceId, (x) => ({ ...x, here: c.on, streams: c.streams === true }));
      this.presence.set(deviceId, sink!, c.on, c.streams === true); // ensure() rebuilt the sink for this socket
      return;
    }
    if (c.type === "latch") {
      if (!c.on) return void this.ctx.waitUntil(this.pairStub(deviceId, c.with).latch(deviceId, c.with, false).catch(() => {}));
      const friends = await this.friendsOf(deviceId);
      const why = !friends.includes(c.with)
        ? "not_friends"
        : !this.presence.isHere(deviceId)
          ? "not_here"
          : !(await this.isUserStub(c.with).isHere())
            ? "friend_not_here"
            : null;
      if (why) return void this.ctlSend({ type: "latch", by: deviceId, with: c.with, on: false, rejected: why });
      await this.pairStub(deviceId, c.with).latch(deviceId, c.with, true).catch(() => {});
    }
  }

  private markCtlSeen(deviceId: string): void {
    this.markCtl(deviceId, (x) => ({ ...x, lastSeen: Date.now() }));
  }

  private markCtl(deviceId: string, f: (x: CtlAttachment) => CtlAttachment): void {
    for (const ws of this.ctx.getWebSockets("ctl")) {
      const x = ws.deserializeAttachment() as CtlAttachment;
      if (x.kind === "ctl" && x.deviceId === deviceId) ws.serializeAttachment(f(x));
    }
  }

  // ─── /tx: the sender's sockets — one per press (a fast re-press opens another before the
  // previous one closes), so all per-message state is per-SOCKET, never per-DO. ────────────────

  private async onTxControl(ws: WebSocket, a: TxAttachment, c: ReturnType<typeof parseControl>): Promise<void> {
    const deviceId = a.deviceId;
    if (c.type === "ping") return void ws.send(JSON.stringify({ type: "pong", t: c.t, serverTime: Date.now() }));
    if (c.type !== "start") {
      if (c.type === "end") {
        // An end during the start's in-flight window is stashed, not dropped — the DO processes
        // each socket message as its own event, so the Bun relay's synchronous ordering is gone.
        const stash = this.txStash.get(ws);
        if (a.starting && stash) stash.end = true;
        else if (a.msgId && !a.ended) return await this.endTx(a.msgId, false);
      }
      return;
    }
    if ((a.msgId && !a.ended) || a.starting) return void ws.send(JSON.stringify({ type: "error", code: "bad_request", message: "already started" }));
    // A rolled start resets the socket's per-message state NOW, synchronously — frames arriving
    // during the in-flight window must stash, not get dropped on the previous message's ended flag.
    a.msgId = undefined;
    a.ended = false;
    this.setTx(ws, a);
    const refuse = (message: string) => {
      a.starting = false;
      this.setTx(ws, a);
      this.txStash.delete(ws);
      ws.send(JSON.stringify({ type: "error", code: "bad_request", message }));
      ws.close(4403, "refused");
    };
    if (c.from !== deviceId) return refuse("from must equal deviceId");
    // Frames can arrive while the friendship check and the pair RPC are in flight: stash them raw,
    // forward once the pair accepted (plan Review Focus 1). A refused start drops them, exactly
    // as a frame before any start is dropped.
    a.starting = true;
    this.setTx(ws, a);
    this.txStash.set(ws, { msgId: c.msgId, to: c.to, bytes: [] });
    const friends = await this.friendsOf(deviceId);
    if (c.to === c.from || !friends.includes(c.to)) return refuse("not_friends");
    const r = await this.pairStub(deviceId, c.to)
      .start({
        msgId: c.msgId,
        from: c.from,
        to: c.to,
        senderName: c.senderName ?? c.from,
        codec: c.codec,
        mode: c.mode,
        fromHere: this.presence.isHere(deviceId),
      })
      .catch((e): { error: string } => ({ error: String(e) }));
    if ("error" in r) {
      ws.send(JSON.stringify({ type: "error", code: "bad_request", message: r.error }));
      a.starting = false;
      this.setTx(ws, a);
      this.txStash.delete(ws);
      ws.close(4403, "refused");
      return;
    }
    a.msgId = c.msgId;
    a.ended = false;
    a.starting = false;
    this.setTx(ws, a);
    this.txTo.set(c.msgId, { to: c.to, ws });
    this.queue.setTransmitting(deviceId, true);
    await this.ctx.storage.put("tx", { msgId: c.msgId, to: c.to }).catch(() => {});
    await this.persist(); // the transmitting hold must survive an eviction mid-press
    this.armTxIdle(c.msgId);
    this.ctx.waitUntil(this.env.TELEMETRY_DO.get(this.env.TELEMETRY_DO.idFromName("global")).server(c.msgId, { relayStart: Date.now() }).catch(() => {}));
    // Whatever arrived during the awaits goes in now, in order; a stashed end ends the message
    // right after (the phone may pipeline end behind its last frame). The stash-flushed frames are
    // this message's last activity: the idle timer runs from here.
    const stash = this.txStash.get(ws);
    this.txStash.delete(ws);
    if (stash?.bytes.length) this.enqueueTx(c.msgId, c.to, stash.bytes);
    if (stash?.end) await this.endTx(c.msgId, false);
    else if (stash) this.armTxIdle(c.msgId);
  }

  private onTxFrame(ws: WebSocket, a: TxAttachment, bytes: Uint8Array): void {
    if (a.ended) return;
    // A start is still in flight: stash the frame raw until the pair accepted it (Review Focus 1).
    if (a.starting) {
      const stash = this.txStash.get(ws);
      if (stash && stash.bytes.length < STASH_CAP) stash.bytes.push(bytes);
      return;
    }
    if (!a.msgId) return; // frames before any start are dropped, as they always were
    const to = this.txTo.get(a.msgId)?.to;
    if (to === undefined) return;
    this.enqueueTx(a.msgId, to, [bytes]);
  }

  /** Copy is the caller's. Pushes in order and wakes the one pump for this message. */
  private enqueueTx(msgId: string, to: string, frames: Uint8Array[]): void {
    // Before the pump yields. An alarm in that gap used to see the previous deadline and
    // truncate a sender whose frame had already arrived.
    this.armTxIdle(msgId);
    let q = this.txQueues.get(msgId);
    if (!q) {
      q = { to, frames: [], closed: false };
      this.txQueues.set(msgId, q);
    }
    if (q.closed) return;
    q.frames.push(...frames);
    q.wake?.();
    if (!q.job) this.startTxPump(msgId, q);
  }

  /** One pump per message, started on the event that enqueued the first frame and held with
   *  waitUntil for the whole utterance. Restarting it later would need a fresh waitUntil, and
   *  that throws once the opening event has finished. */
  private startTxPump(msgId: string, q: TxQueue): void {
    let resolve!: () => void;
    const job = new Promise<void>((r) => { resolve = r; });
    q.job = job;
    this.ctx.waitUntil(job);
    void this.drainTx(msgId, q).finally(() => {
      if (q.job === job) q.job = undefined;
      resolve();
    });
  }

  private async drainTx(msgId: string, q: TxQueue): Promise<void> {
    while (this.txQueues.get(msgId) === q) {
      if (q.frames.length === 0) {
        if (q.closed) return;
        await new Promise<void>((resolve) => {
          q.wake = () => {
            q.wake = undefined;
            resolve();
          };
        });
        continue;
      }
      const batch = q.frames.splice(0, TX_BATCH_FRAMES);
      try {
        await this.pairStub(this.userId(), q.to).appendFrames(msgId, batch);
        // The idle window runs from when the relay accepted the audio, not from when it was
        // queued. A deadline set only at queue time expires while this RPC is still in flight.
        if (!q.closed) this.armTxIdle(msgId);
      } catch (e) {
        console.log(`[tx] ${msgId} forward FAILED ${e}`);
      }
    }
  }

  /** Blocks until every queued frame has been handed to the pair. end() must not run first:
   *  it would drop a frame the mic already sent. */
  private async flushTx(msgId: string): Promise<void> {
    const q = this.txQueues.get(msgId);
    if (!q) return;
    q.closed = true;
    q.wake?.();
    const job = q.job;
    if (job) await job;
    if (this.txQueues.get(msgId) === q) this.txQueues.delete(msgId);
  }

  private armTxIdle(msgId: string): void {
    const dueAt = Date.now() + num(this.env.TX_IDLE_MS, 5_000);
    this.txIdleLive = { msgId, dueAt };
    this.maybeAlarm(dueAt);
    void this.ctx.storage.put("txIdle", { msgId, dueAt }).catch(() => {});
  }

  private async endTx(msgId: string, truncated: boolean): Promise<void> {
    const entry = this.txTo.get(msgId);
    this.txTo.delete(msgId);
    if (this.txIdleLive?.msgId === msgId) this.txIdleLive = undefined;
    if (entry) this.txStash.delete(entry.ws);
    await this.ctx.storage.delete("tx").catch(() => {});
    await this.ctx.storage.delete("txIdle").catch(() => {});
    const ws = entry?.ws;
    if (ws) {
      const a = ws.deserializeAttachment() as TxAttachment;
      if (a.msgId === msgId) this.setTx(ws, { ...a, ended: true });
    }
    if (entry !== undefined) {
      await this.flushTx(msgId);
      await this.pairStub(this.userId(), entry.to).end(msgId, truncated).catch(() => {});
    }
    this.queue.setTransmitting(this.userId(), false);
    await this.persist(); // the hold's release must survive an eviction too
  }

  private setTx(ws: WebSocket, a: TxAttachment): void {
    ws.serializeAttachment(a);
  }

  // ─── wake routing (the Bun relay's PushRouter, DO-local) ───────────────────────────────────

  private async wake(receiverId: string, msgId: string): Promise<WakeResult> {
    const serverSentAt = Date.now();
    const row = await new D1MessageLog(this.env.DB, this.env.AUDIO).get(msgId);
    const from = row?.from ?? receiverId;
    const sender = await new D1UserStore(this.env.DB).byId(from);
    const senderName = sender?.name ?? from;
    this.expireStaleHere();
    // The socket write is cheap and wakes a process that is actually suspended in the background.
    // It is not proof the phone is alive: the edge holds the TCP connection after the app is
    // swiped away, and ws.send still succeeds. The VPS saw that TCP drop and then used FCM.
    // Push unless the phone is here. A warm-mode process also gets the socket message; the
    // phone drops the duplicate.
    const onSocket = await this.ctlSend({ type: "incoming", msgId, from, senderName, serverSentAt });
    if (onSocket && this.presence.isHere(receiverId)) return { via: "control", sentAt: Date.now() };
    const reg = await this.registry(receiverId);
    if (!reg || reg.platform !== "android" || !this.fcm) {
      if (onSocket) return { via: "control", sentAt: Date.now() };
      return { via: "none", sentAt: Date.now() };
    }
    // The write above can succeed into a socket the phone will never read. Do not report that
    // as delivery: a failed push has to stay a failure or the queue waits on a dead process.
    if (onSocket) console.log(`[wake] ${msgId} ${receiverId} socket listed, not here; pushing`);
    const r = await this.fcm.send(reg.token, { msgId, from, senderName, relayUrl: this.env.PUBLIC_RELAY_URL, serverSentAt });
    // FCM says the token is dead: forget it until the device re-registers.
    if (r.status === 404 || r.error?.includes("UNREGISTERED")) {
      await new D1Registry(this.env.DB).remove(receiverId);
      this.registryCache.delete(receiverId);
    }
    return { via: "fcm", sentAt: Date.now(), status: r.status, error: r.error };
  }

  private async registry(deviceId: string): Promise<{ platform: "android" | "ios"; token: string } | undefined> {
    if (this.registryCache.has(deviceId)) return this.registryCache.get(deviceId);
    const r = await new D1Registry(this.env.DB).get(deviceId);
    const value = r ? { platform: r.platform, token: r.token } : undefined;
    this.registryCache.set(deviceId, value);
    return value;
  }

  // ─── missed / held (the Bun relay's bookkeeping, relocated) ────────────────────────────────

  private onFinished(_receiverId: string, msgId: string, reason: FinishReason): void {
    // Held: the phone posted its own notification, which replaces the missed push (spec §6.4).
    if (reason === "played" || reason === "held") return;
    if (reason === "no_ack") {
      // The receiver was connected: give a slow player time to report /played or /held first.
      const dueAt = Date.now() + num(this.env.MISSED_GRACE_MS, 30_000);
      this.book.grace = this.book.grace.filter(([id]) => id !== msgId);
      this.book.grace.push([msgId, dueAt]);
      this.maybeAlarm(dueAt);
      setTimeout(() => void this.graceFired(msgId), Math.max(0, dueAt - Date.now()));
      return void this.persist();
    }
    void this.considerMissed(msgId);
  }

  private async graceFired(msgId: string): Promise<void> {
    this.book.grace = this.book.grace.filter(([id]) => id !== msgId);
    await this.considerMissed(msgId);
  }

  private async considerMissed(msgId: string): Promise<void> {
    try {
      const messages = new D1MessageLog(this.env.DB, this.env.AUDIO);
      const row = await messages.get(msgId);
      if (!row) return;
      if (row.endedAt === null) {
        if (!this.book.missedCandidates.includes(msgId)) this.book.missedCandidates.push(msgId);
      } else {
        await this.notifyMissed(msgId, messages, row.from, row.to);
      }
      await this.persist();
    } catch (e) {
      console.log(`[missed] ${msgId} FAILED ${e}`);
    }
  }

  private async notifyMissed(msgId: string, messages: D1MessageLog, from: string, to: string): Promise<void> {
    const row = await messages.get(msgId);
    if (!row || row.endedAt === null || row.heard) return;
    this.book.missedCandidates = this.book.missedCandidates.filter((id) => id !== msgId);
    await messages.markMissed(msgId);
    const sender = await new D1UserStore(this.env.DB).byId(from);
    const senderName = sender?.name ?? from;
    const count = await messages.unheardFrom(to, from);
    // FCM only (never the warm socket), normal priority, kept for a day.
    const reg = await this.registry(to);
    if (reg && reg.platform === "android" && this.fcm) {
      const r = await this.fcm
        .sendData(reg.token, { type: "missed", senderId: from, senderName, count: String(count) }, { priority: "NORMAL", ttl: "86400s" })
        .catch(() => undefined);
      if (r && (r.status === 404 || r.error?.includes("UNREGISTERED"))) {
        await new D1Registry(this.env.DB).remove(to);
        this.registryCache.delete(to);
      }
    }
    await this.persist();
  }

  // ─── presence fan-out ──────────────────────────────────────────────────────────────────────

  private onPresenceChange(id: string, here: boolean): void {
    console.log(`[presence] ${id} ${here ? "here" : "gone"}`);
    this.ctx.waitUntil(this.fanPresence(id, here));
  }

  /** Tell friends, and on leave release every latch this person is in (the Bun relay's live.release). */
  private async fanPresence(id: string, here: boolean): Promise<void> {
    const friends = await this.friendsOf(id);
    for (const f of friends) this.ctx.waitUntil(this.isUserStub(f).emit({ type: "presence", friendId: id, here }).catch(() => {}));
    if (here) return;
    for (const f of friends) this.ctx.waitUntil(this.pairStub(id, f).release(id).catch(() => {}));
    // Live streams in flight fall back to the cold path (live talk spec §5.3, §6.2).
    for (const [msgId, from] of [...this.liveStreams]) {
      this.liveStreams.delete(msgId);
      this.ctx.waitUntil(this.pairStub(from, id).receiverLeft(id).catch(() => {}));
    }
  }

  private async friendsOf(id: string): Promise<string[]> {
    const list = await new D1UserStore(this.env.DB).friendsOf(id);
    return list.map((f) => f.id);
  }

  // ─── RPC surface (router, PairDO and tests call these) ────────────────────────────────────

  /** Router-facing event sink: pushes to this user's /events sockets. */
  async emit(e: ServerEvent): Promise<void> {
    await this.ensure();
    for (const ws of this.ctx.getWebSockets("events")) ws.send(JSON.stringify(e));
  }

  async isHere(): Promise<boolean> {
    await this.ensure();
    this.expireStaleHere();
    return this.presence.isHere(this.userId());
  }

  /** POST /register wrote a new token. Drop a cached miss so the next wake reads D1. */
  async forgetRegistry(): Promise<void> {
    this.registryCache.delete(this.userId());
  }

  /** Sends a control to this user's current ctl socket. False if there is none (here or not). */
  async ctlSend(m: ServerControl | Record<string, unknown>): Promise<boolean> {
    await this.ensure();
    const ws = this.currentCtl();
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(m));
      return true;
    } catch {
      return false;
    }
  }

  /** Live audio over the current ctl socket — same write path as incoming and streamEnd, so ordered. */
  async ctlBytes(b: Uint8Array): Promise<boolean> {
    return this.ctlBytesMany([b]);
  }

  /** Several live frames in one RPC. One cross-DO hop per 20 ms frame cannot keep up with the mic. */
  async ctlBytesMany(frames: Uint8Array[]): Promise<boolean> {
    await this.ensure();
    const ws = this.currentCtl();
    if (!ws) return false;
    try {
      // Copy: ws.send can keep the buffer, and the RPC memory may be reused for the next batch.
      for (const b of frames) ws.send(new Uint8Array(b));
      return true;
    } catch {
      return false;
    }
  }

  /** A live stream to this user: records it and sends `incoming`, assigning its stream number.
   *  `sent` is false when there is no ctl socket at all — the caller falls back to the cold path. */
  async liveIncoming(m: { msgId: string; from: string; senderName: string; serverSentAt: number }): Promise<{ stream: number | null; sent: boolean }> {
    await this.ensure();
    // A stale "here" would take live audio into a socket nobody is reading, and skip the queue.
    this.expireStaleHere();
    if (!this.presence.isHere(this.userId())) return { stream: null, sent: false };
    this.liveStreams.set(m.msgId, m.from);
    const stream = this.presence.canStream(this.userId()) ? await this.nextStream() : null;
    const sent = await this.ctlSend({
      type: "incoming",
      msgId: m.msgId,
      from: m.from,
      senderName: m.senderName,
      serverSentAt: m.serverSentAt,
      live: true,
      ...(stream !== null ? { stream } : {}),
    });
    if (!sent) {
      this.liveStreams.delete(m.msgId);
      return { stream: null, sent: false };
    }
    return { stream, sent: true };
  }

  /** The live stream is over (all its frames sent); closes the number and stops tracking it. */
  async streamEnd(stream: number, msgId: string, truncated: boolean): Promise<void> {
    await this.ensure();
    this.liveStreams.delete(msgId);
    await this.ctlSend({ type: "streamEnd", stream, msgId, truncated });
  }

  /** Monotonic per-device stream numbers, persisted: never reused across eviction (handoff #2). */
  async nextStream(): Promise<number> {
    await this.ensure();
    this.streamCount += 1;
    void this.ctx.storage.put("streamNo", this.streamCount).catch(() => {});
    return this.streamCount;
  }

  async enqueue(receiverId: string, msgId: string): Promise<void> {
    await this.ensure();
    this.queue.enqueue(receiverId, msgId);
    await this.persist();
  }

  async onRxConnected(receiverId: string, msgId: string): Promise<void> {
    await this.ensure();
    this.queue.onRxConnected(receiverId, msgId);
    await this.persist();
  }

  async onMessageEnded(msgId: string): Promise<void> {
    await this.ensure();
    this.queue.onMessageEnded(msgId);
    await this.persist();
  }

  /** The PairDO persisted a message (PairDO.end): a missed candidate can now be notified. */
  async onKept(msgId: string): Promise<void> {
    await this.ensure();
    if (!this.book.missedCandidates.includes(msgId)) return;
    const messages = new D1MessageLog(this.env.DB, this.env.AUDIO);
    const row = await messages.get(msgId);
    if (!row) return;
    this.book.missedCandidates = this.book.missedCandidates.filter((id) => id !== msgId);
    await this.notifyMissed(msgId, messages, row.from, row.to);
  }

  async onPlayed(receiverId: string, msgId: string): Promise<void> {
    await this.ensure();
    this.queue.onPlayed(receiverId, msgId);
    await this.persist();
  }

  /** The full /held bookkeeping (the Bun relay's, relocated): ack, grace cancel, one held event. */
  async onHeld(receiverId: string, msgId: string): Promise<void> {
    await this.ensure();
    const messages = new D1MessageLog(this.env.DB, this.env.AUDIO);
    const row = await messages.get(msgId);
    if (row && row.to !== receiverId) return; // only the receiver can hold its message
    const wasCurrent = this.queue.onHeld(receiverId, msgId);
    const grace = this.book.grace.find(([id]) => id === msgId);
    const pendingMissed = grace !== undefined || this.book.missedCandidates.includes(msgId);
    this.book.grace = this.book.grace.filter(([id]) => id !== msgId);
    this.book.missedCandidates = this.book.missedCandidates.filter((id) => id !== msgId);
    // A message still queued behind another changes nothing: no event, its missed push stays possible.
    if (!wasCurrent && !pendingMissed) return void this.persist();
    if (!row || row.heard || this.book.heldIds.includes(msgId)) return void this.persist();
    this.book.heldIds.push(msgId);
    if (this.book.heldIds.length > HELD_IDS_CAP) this.book.heldIds.shift();
    const e: ServerEvent = { type: "held", msgId, from: row.from, to: row.to };
    await this.emit(e);
    this.ctx.waitUntil(this.isUserStub(row.from).emit(e).catch(() => {}));
    await this.persist();
  }

  async onUndeliverable(receiverId: string, msgId: string): Promise<void> {
    await this.ensure();
    this.queue.onUndeliverable(receiverId, msgId);
    await this.persist();
  }

  // ─── helpers ──────────────────────────────────────────────────────────────────────────────

  private userId(): string {
    return this.ctx.id.name!;
  }

  private isUserStub(id: string) {
    return this.env.USER_DO.get(this.env.USER_DO.idFromName(id));
  }

  private pairStub(x: string, y: string) {
    const key = x < y ? `${x}|${y}` : `${y}|${x}`;
    return this.env.PAIR_DO.get(this.env.PAIR_DO.idFromName(key));
  }
}
