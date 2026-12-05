// RelayPair — the per-pair Durable Object (workers-relay design §6.2, plan Task 7).
//
// Owns everything between two people: the in-memory message buffers with the /rx sockets replaying
// from frame 0 (the cold path's zero-RPC leg), live forwarding to the receiver's UserDO (incoming →
// stream frames → streamEnd, one ordered write path — live-ctl handoff #1), latch/live state with
// its grace, the live-stretch log, end-of-message persistence (D1 rows + R2 WAVs) and the batch
// transcription queue. The sender's UserDO forwards start/append/end over RPC; the receiver's
// UserDO carries the wake, the queue and the ctl socket.
//
// Awaits the D1 `messages` insert before any wake goes out (design §8): the row always exists when
// a push does, so old builds' /rx resolution finds it. Buffers are memory, like the VPS relay: an
// eviction mid-message loses the in-flight buffer (the phone reconnects its /rx, the store's
// wait-for-start rejects it, and the voice note is safe — it persists at end).
import { DurableObject } from "cloudflare:workers";
import { ForbiddenError, MessageStore, type StoredMessage } from "../../../src/messageStore";
import { LiveState, SUMMARY_MIN_MS, transcriptText, type LiveLog } from "../../../src/live";
import type { ServerEvent } from "../../../src/events";
import { encodeStreamFrame, MSG_ID_RE, type Codec } from "../../../src/protocol";
import { framesToPcm } from "../../../src/audio";
import { OpenAiTranscriber, TranscriptionQueue, type SpeechContext } from "../../../src/transcribe";
import { DeepInfraSummarizer } from "../../../src/summarize";
import { D1LiveLog } from "../stores/d1Live";
import { D1MessageLog } from "../stores/d1Messages";
import { D1UserStore } from "../stores/d1Users";
import type { Env } from "../index";

const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);

/** One message in flight through this pair (the Bun relay's tx-socket bookkeeping, relocated). */
interface InFlight {
  from: string;
  to: string;
  /** Live: frames also go to the receiver's ctl under this stream number. */
  streamNo?: number;
  /** Latched talk: an utterance of the pair's open stretch, kept as a transcript only. */
  stretchId?: string;
  framesIn: number;
}

type RxAttachment = { kind: "rx"; deviceId: string; msgId: string; closed?: boolean };

/** The frame whose arrival gets timestamped for the steady mid-sentence delay (2 s in). */
const STEADY_SAMPLE_FRAME = 100;

export class RelayPair extends DurableObject<Env> {
  private init?: Promise<void>;
  private store!: MessageStore;
  private live!: LiveState;
  private liveLog!: LiveLog;
  private messages!: D1MessageLog;
  private transcriptions!: TranscriptionQueue;
  private liveTranscriptions!: TranscriptionQueue;
  private inFlight = new Map<string, InFlight>();
  /** The receiver's ctl write path, chained so incoming → frames → streamEnd can never reorder. */
  private ctlChain = new Map<string, Promise<void>>();
  /** Live /rx subscribers' detach handles, by socket (dies with the instance, like the buffers). */
  private rxUnsub = new Map<WebSocket, () => void>();
  private finishing = new Set<Promise<void>>();
  private finishChains = new Map<string, Promise<void>>();
  private nextAlarm?: number;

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

    this.store = new MessageStore({ waitForStartMs: num(env.RX_WAIT_FOR_START_MS, 5_000) });
    this.messages = new D1MessageLog(env.DB, env.AUDIO);
    this.liveLog = new D1LiveLog(env.DB, env.AUDIO);
    const languages = (env.TRANSCRIBE_LANGUAGES ?? "da,en").split(",").map((l) => l.trim()).filter(Boolean);
    const transcriber = env.OPENAI_API_KEY ? new OpenAiTranscriber(env.OPENAI_API_KEY, { languages }) : undefined;

    /** Hints for the transcriber: who is talking to whom, and names they're likely to say. */
    const speechContext = async (from: string, to: string, live: boolean): Promise<SpeechContext> => {
      const users = new D1UserStore(env.DB);
      const [ua, ub, fa, fb] = await Promise.all([users.byId(from), users.byId(to), users.friendsOf(from), users.friendsOf(to)]);
      const a = ua?.name ?? "";
      const b = ub?.name ?? "";
      return {
        prompt: live ? `A live voice conversation between two friends, ${a} and ${b}.` : `A voice message from ${a} to their friend ${b}.`,
        keywords: [a, b, ...[...fa, ...fb].map((f) => f.name)],
      };
    };
    const saveTranscript = async (id: string, status: "done" | "failed" | "none", text?: string) => {
      await this.messages.setTranscript(id, status, text);
      const row = await this.messages.get(id);
      if (!row) return;
      void this.emitBoth(row.from, row.to, { type: "transcript", msgId: id, status, text });
    };

    const messageJob = {
      load: async (id: string) => this.loadR2Wav(await this.messages.audioPath(id)),
      context: async (id: string) => {
        const r = await this.messages.get(id);
        return r ? speechContext(r.from, r.to, false) : undefined;
      },
      save: (id: string, status: "done" | "failed" | "none", text?: string) => saveTranscript(id, status, text),
    };
    const utteranceJob = {
      load: async (id: string) => this.loadR2Wav(await this.liveLog.utterancePath(id)),
      context: async (id: string) => {
        const p = await this.liveLog.utteranceParties(id);
        return p ? speechContext(p.speaker, p.other, true) : undefined;
      },
      save: async (id: string, status: "done" | "failed" | "none", text?: string) => {
        const stretchId = await this.liveLog.setUtterance(id, status, text);
        if (!stretchId) return;
        const s = await this.liveLog.get(stretchId);
        const utterance = s?.utterances.find((u) => u.id === id);
        if (s && utterance) {
          void this.emitBoth(s.a, s.b, { type: "utterance", stretchId, utterance });
        }
        this.maybeFinish(stretchId);
      },
    };
    this.transcriptions = new TranscriptionQueue({
      transcriber,
      log,
      context: (id) => messageJob.context(id),
      load: (id) => messageJob.load(id),
      save: (id, status, text) => messageJob.save(id, status, text),
    });
    this.liveTranscriptions = new TranscriptionQueue({
      transcriber,
      log,
      context: (id) => utteranceJob.context(id),
      load: (id) => utteranceJob.load(id),
      save: (id, status, text) => utteranceJob.save(id, status, text),
    });

    this.live = new LiveState({
      graceMs: num(env.LIVE_GRACE_MS, 5_000),
      setTimer,
      clearTimer,
      onLatch: (by, w, on) => {
        const e: ServerEvent = { type: "latch", by, with: w, on };
        void this.emitBoth(by, w, e);
        void this.userStub(by).ctlSend({ type: "latch", by, with: w, on }).catch(() => {});
        void this.userStub(w).ctlSend({ type: "latch", by, with: w, on }).catch(() => {});
      },
      onOpened: (a, b, at) => {
        const id = this.liveLog.open(a, b, at); // sync id, queued insert (design §6)
        log(`[live] stretch ${id} ${a} ↔ ${b} open`);
        void this.emitStretch(id);
        return id;
      },
      onClosed: (id, _a, _b, at) => {
        const p = this.liveLog
          .close(id, at)
          .then(async () => {
            log(`[live] stretch ${id} closed`);
            await this.emitStretch(id);
            this.maybeFinish(id);
          })
          .catch((e) => log(`[live] close ${id} FAILED ${e}`))
          .finally(() => this.finishing.delete(p));
        this.finishing.add(p);
      },
    });

    // A hibernated /rx socket outlives the isolate; its buffer did not. Re-subscribe it: the
    // message is usually gone (unknown_msg → the phone reconnects), or the tail still streams.
    for (const ws of this.ctx.getWebSockets("rx")) {
      const a = ws.deserializeAttachment() as RxAttachment;
      if (!a.closed) this.ctx.waitUntil(this.attachRx(ws, a.deviceId, a.msgId));
    }

    // Startup recovery, the Bun relay's order: close abandoned stretches, re-queue pending work.
    this.ctx.waitUntil(
      this.liveLog
        .closeAbandoned()
        .then(async () => {
          const ids = await this.liveLog.pendingUtterances();
          for (const id of ids) this.liveTranscriptions.enqueue(id);
          for (const id of await this.liveLog.pendingStretches()) this.maybeFinish(id);
          for (const id of await this.messages.pendingTranscripts()) this.transcriptions.enqueue(id);
        })
        .catch((e) => log(`[live] startup requeue FAILED ${e}`)),
    );
  }

  // ─── the alarm backstop (stretch grace, retention sweep) ───────────────────────────────────

  private maybeAlarm(dueAt: number): void {
    if (this.nextAlarm === undefined || dueAt < this.nextAlarm) {
      this.nextAlarm = dueAt;
      void this.ctx.storage.setAlarm(dueAt).catch(() => {});
    }
  }

  async alarm(): Promise<void> {
    await this.ensure();
    this.store.sweep(); // 10-minute retention; one sweep per activity burst
    this.nextAlarm = undefined;
  }

  // ─── /rx: replay from frame 0, then the live tail — no RPC per frame ───────────────────────

  async fetch(req: Request): Promise<Response> {
    await this.ensure();
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/rx/") || req.headers.get("Upgrade") !== "websocket") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    let msgId: string;
    try {
      msgId = decodeURIComponent(url.pathname.slice(4));
    } catch {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    const deviceId = url.searchParams.get("deviceId") ?? "";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["rx"]);
    const a: RxAttachment = { kind: "rx", deviceId, msgId };
    server.serializeAttachment(a);
    // The subscribe may wait for "start" (up to 5 s) — it must outlive this response.
    this.ctx.waitUntil(this.attachRx(server, deviceId, msgId));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Subscribes a live (or hibernated) rx socket to the buffer. Shared by fetch and DO-wake. */
  private async attachRx(ws: WebSocket, deviceId: string, msgId: string): Promise<void> {
    let off: () => void;
    try {
      off = await this.store.subscribe(
        msgId,
        {
          onFrame: (f) => ws.send(f),
          onEnd: (truncated) => {
            ws.send(JSON.stringify({ type: "end", truncated }));
            ws.close(1000);
          },
        },
        // Only the sender or the recipient may listen, checked once the message exists.
        (m) => {
          if (m.from !== deviceId && m.to !== deviceId) throw new ForbiddenError();
          if (m.to === deviceId) {
            void this.userStub(deviceId).onRxConnected(deviceId, msgId).catch(() => {});
            void this.env.TELEMETRY_DO.get(this.env.TELEMETRY_DO.idFromName("global")).server(msgId, { rxAccepted: Date.now() }).catch(() => {});
          }
          return true;
        },
      );
    } catch (e) {
      if (e instanceof ForbiddenError) {
        ws.send(JSON.stringify({ type: "error", code: "forbidden", message: "not_yours" }));
        ws.close(4403);
      } else {
        ws.send(JSON.stringify({ type: "error", code: "unknown_msg" }));
        ws.close(4404);
      }
      return;
    }
    const a = ws.deserializeAttachment() as RxAttachment;
    // The socket may have closed while we waited for "start": don't leave a subscriber behind.
    if (a.closed) return off();
    this.rxUnsub.set(ws, off);
    ws.serializeAttachment({ ...a, attached: true });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.ensure();
    const a = ws.deserializeAttachment() as RxAttachment & { attached?: boolean };
    ws.serializeAttachment({ ...a, closed: true });
    this.rxUnsub.get(ws)?.();
    this.rxUnsub.delete(ws);
  }

  // ─── RPC surface (the sender's UserDO, and tests, call these) ─────────────────────────────

  async start(m: {
    msgId: string;
    from: string;
    to: string;
    senderName: string;
    codec: Codec;
    mode?: "message" | "live";
    fromHere: boolean;
  }): Promise<{ ok: true } | { error: string }> {
    await this.ensure();
    if (!MSG_ID_RE.test(m.msgId)) return { error: "invalid msgId" };
    try {
      this.store.start({ msgId: m.msgId, from: m.from, to: m.to, senderName: m.senderName, codec: m.codec, startedAt: Date.now() });
    } catch (e) {
      return { error: String(e) };
    }
    // The row must exist before any wake goes out (design §8): old builds resolve /rx through it.
    await this.messages.started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: Date.now() });
    const toHere = await this.userStub(m.to).isHere().catch(() => false);
    const live = m.fromHere && toHere;
    const d: InFlight = { from: m.from, to: m.to, framesIn: 0 };
    if (live) {
      // Latched talk is an utterance of the pair's open stretch; without one it's a message.
      d.stretchId = m.mode === "live" ? this.live.stretchBetween(m.from, m.to) : undefined;
      const r = await this.userStub(m.to).liveIncoming({ msgId: m.msgId, from: m.from, senderName: m.senderName, serverSentAt: Date.now() });
      if (!r.sent) {
        delete d.stretchId; // no ctl socket at all: the cold path
      } else {
        d.streamNo = r.stream ?? undefined; // null stream: the receiver replays over /rx, as before
      }
    }
    this.inFlight.set(m.msgId, d);
    console.log(`[tx] ${m.msgId} start ${m.from} → ${m.to}${live ? (d.stretchId ? " (live, latched)" : " (live)") : ""}`);
    if (!d.stretchId) {
      const e: ServerEvent = { type: "message", phase: "started", msgId: m.msgId, from: m.from, to: m.to, at: Date.now() };
      void this.userStub(m.from).emit(e).catch(() => {});
      void this.userStub(m.to).emit(e).catch(() => {});
      if (!live) void this.userStub(m.to).enqueue(m.to, m.msgId).catch(() => {});
    }
    this.maybeAlarm(Date.now() + 60_000); // one retention sweep per activity burst
    return { ok: true };
  }

  async append(msgId: string, bytes: Uint8Array): Promise<void> {
    await this.ensure();
    // Copy: an RPC-transferred buffer can be detached once this event ends, and the store keeps
    // these bytes for every later replay — they must be ours.
    const owned = new Uint8Array(bytes);
    const d = this.inFlight.get(msgId);
    this.store.append(msgId, owned); // local /rx subscribers get it from the store
    if (!d || d.streamNo === undefined) return;
    // Streaming over the receiver's /ctl: forward as it arrives (the store already buffered it).
    const sent = await this.ctlWrite(d.to, () => this.userStub(d.to).ctlBytes(encodeStreamFrame(d.streamNo!, owned)));
    if (!sent) return void this.fallBackToCold(msgId, d);
    d.framesIn += 1;
    if (d.framesIn === STEADY_SAMPLE_FRAME) {
      void this.env.TELEMETRY_DO.get(this.env.TELEMETRY_DO.idFromName("global")).server(msgId, { steadyFrameAt: Date.now() }).catch(() => {});
    }
  }

  async end(msgId: string, truncated: boolean): Promise<void> {
    await this.ensure();
    const d = this.inFlight.get(msgId);
    this.inFlight.delete(msgId);
    this.store.end(msgId, truncated);
    // The live stream over the receiver's /ctl is over, right after the last forwarded frame.
    if (d?.streamNo !== undefined) {
      await this.ctlWrite(d.to, () => this.userStub(d.to).streamEnd(d.streamNo!, msgId, truncated).then(() => true));
    }
    const m = this.store.get(msgId);
    console.log(`[tx] ${msgId} end${truncated ? " (truncated)" : ""} frames=${m?.frames.length}${d?.stretchId ? " (live)" : ""}`);
    if (!m) return;
    if (d?.stretchId) {
      // Latched talk: a transcript-only utterance of the stretch (live talk spec §6.3).
      if (m.frames.length === 0 || m.codec !== "pcm16/16000") return;
      try {
        await this.liveLog.addUtterance({ id: msgId, stretchId: d.stretchId, speaker: m.from, startedAt: m.startedAt, endedAt: m.endedAt ?? Date.now(), pcm: framesToPcm(m.frames) });
        this.liveTranscriptions.enqueue(msgId);
      } catch (e) {
        console.log(`[live] utterance ${msgId} FAILED ${e}`);
      }
      return;
    }
    // The message path: persist; the receiver's queue learns the end (no waiting for the row).
    void this.userStub(m.to).onMessageEnded(msgId).catch(() => {});
    const { kept, durationMs } = await this.messages.ended(m).catch(() => ({ kept: false, durationMs: 0 }));
    const e: ServerEvent = kept
      ? { type: "message", phase: "ended", msgId, from: m.from, to: m.to, at: Date.now(), durationMs }
      : { type: "message", phase: "discarded", msgId, from: m.from, to: m.to, at: Date.now() };
    void this.userStub(m.from).emit(e).catch(() => {});
    void this.userStub(m.to).emit(e).catch(() => {});
    if (kept) {
      void this.userStub(m.to).onKept(msgId).catch(() => {});
      const row = await this.messages.get(msgId);
      if (row?.transcriptStatus === "pending") this.transcriptions.enqueue(msgId);
    }
  }

  /** A latch request; the caller's UserDO has already checked friendship and both sides here. */
  async latch(by: string, withId: string, on: boolean): Promise<void> {
    await this.ensure();
    this.live.latch(by, withId, on);
  }

  /** The receiver left (presence lost) while a live stream was in flight: the cold path takes over. */
  async receiverLeft(user: string): Promise<void> {
    await this.ensure();
    for (const [msgId, d] of [...this.inFlight]) {
      if (d.to === user) this.fallBackToCold(msgId, d);
    }
  }

  // ─── live-ctl handoff #1: one ordered write path per receiver ─────────────────────────────

  private async ctlWrite(to: string, write: () => Promise<boolean>): Promise<boolean> {
    let ok = true;
    const job = (this.ctlChain.get(to) ?? Promise.resolve()).then(async () => {
      ok = await write().catch(() => false);
    });
    this.ctlChain.set(to, job);
    await job.catch(() => {});
    return ok;
  }

  // ─── the live stretch tail (from the Bun relay's endTx, relocated) ────────────────────────

  private fallBackToCold(msgId: string, d: InFlight): void {
    this.inFlight.delete(msgId);
    const m = this.store.get(msgId);
    if (!m || d.streamNo === undefined) return;
    d.streamNo = undefined;
    if (d.stretchId) {
      d.stretchId = undefined; // it becomes a normal message, with its audio kept
      void this.messages.started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: m.startedAt }).catch(() => {});
      const e: ServerEvent = { type: "message", phase: "started", msgId: m.msgId, from: m.from, to: m.to, at: Date.now() };
      void this.userStub(m.from).emit(e).catch(() => {});
      void this.userStub(m.to).emit(e).catch(() => {});
    }
    console.log(`[live] ${msgId}: ${m.to} left; falling back to the cold path`);
    void this.userStub(m.to).enqueue(m.to, m.msgId).catch(() => {});
    if (m.endedAt !== undefined) void this.userStub(m.to).onMessageEnded(m.msgId).catch(() => {});
  }

  private async emitBoth(x: string, y: string, e: ServerEvent): Promise<void> {
    void this.userStub(x).emit(e).catch(() => {});
    if (y !== x) void this.userStub(y).emit(e).catch(() => {});
  }

  private async emitStretch(id: string): Promise<void> {
    try {
      const s = await this.liveLog.get(id);
      if (!s) return;
      void this.userStub(s.a).emit({ type: "live", stretch: s }).catch(() => {});
      void this.userStub(s.b).emit({ type: "live", stretch: s }).catch(() => {});
    } catch (e) {
      console.log(`[live] stretch ${id} FAILED ${e}`);
    }
  }

  /** Serialized per stretch: two callers (the last utterance's save and the stretch close) could
   *  otherwise both pass readyToFinish and summarize twice. */
  private maybeFinish(id: string): void {
    const prev = this.finishChains.get(id) ?? Promise.resolve();
    const job = prev.then(() => this.doMaybeFinish(id));
    this.finishChains.set(id, job);
    this.finishing.add(job);
    void job.finally(() => {
      if (this.finishChains.get(id) === job) this.finishChains.delete(id);
      this.finishing.delete(job);
    });
  }

  private async doMaybeFinish(id: string): Promise<void> {
    if (!(await this.liveLog.readyToFinish(id))) return;
    const s = await this.liveLog.get(id);
    if (!s) return;
    await this.liveLog.finish(id, null); // claim it, so a second caller doesn't summarize twice
    const long = s.endedAt !== null && s.endedAt - s.startedAt >= SUMMARY_MIN_MS;
    const names = new Map<string, string>();
    for (const u of s.utterances) {
      if (!names.has(u.speaker)) names.set(u.speaker, (await new D1UserStore(this.env.DB).byId(u.speaker))?.name ?? "Someone");
    }
    const text = transcriptText(s, (u) => names.get(u) ?? "Someone");
    if (!long || !this.env.DEEPINFRA_API_KEY || !text) return void this.emitStretch(id);
    let summary: string | null = null;
    try {
      summary = await new DeepInfraSummarizer(this.env.DEEPINFRA_API_KEY, this.env.DEEPINFRA_SUMMARY_MODEL || undefined).summarize(text);
    } catch (e) {
      console.log(`[summary] ${id} FAILED ${e}`);
    }
    await this.liveLog.finish(id, summary);
    await this.emitStretch(id);
  }

  /** Resolves when no stretch is being finished (tests). */
  async liveIdle(): Promise<void> {
    await this.ensure();
    while (this.finishing.size) await Promise.all([...this.finishing]);
  }

  private async loadR2Wav(key: string | undefined): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    if (!key) return undefined;
    const obj = await this.env.AUDIO.get(key);
    return obj ? { bytes: new Uint8Array(await obj.arrayBuffer()), mime: "audio/wav" } : undefined;
  }

  private userStub(id: string) {
    return this.env.USER_DO.get(this.env.USER_DO.idFromName(id));
  }
}
