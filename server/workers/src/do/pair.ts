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
import { LiveState, SUMMARY_MIN_MS, transcriptText, type LiveLog, type LiveSnapshot } from "../../../src/live";
import type { ServerEvent } from "../../../src/events";
import { decodeFrame, encodeStreamFrame, MSG_ID_RE, type Codec } from "../../../src/protocol";
import { framesToPcm } from "../../../src/audio";
import { OpenAiTranscriber, TranscriptionQueue, type SpeechContext } from "../../../src/transcribe";
import { DeepInfraSummarizer } from "../../../src/summarize";
import { ElevenLabsRealtimeTranscriber } from "../../../src/realtime";
import { D1LiveLog } from "../stores/d1Live";
import { D1MessageLog } from "../stores/d1Messages";
import { D1UserStore } from "../stores/d1Users";
import { connectOutbound } from "./outboundSocket";
import type { LiveTranscript, StreamingTranscriber } from "../../../src/realtime";
import type { Env } from "../index";

const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);

/** One message in flight through this pair (the Bun relay's tx-socket bookkeeping, relocated). */
interface InFlight {
  from: string;
  to: string;
  /** Both people were here when it started. Falling back clears this so a cold message is not queued twice. */
  live: boolean;
  /** Live: frames also go to the receiver's ctl under this stream number. Absent when the receiver plays over /rx. */
  streamNo?: number;
  /** Latched talk: an utterance of the pair's open stretch, kept as a transcript only. */
  stretchId?: string;
  framesIn: number;
  /** Being transcribed as it's said (fed frame by frame, in seq order). */
  transcript?: LiveTranscript;
  lastSeq?: number;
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
  private streaming?: StreamingTranscriber;
  private inFlight = new Map<string, InFlight>();
  /** The receiver's ctl write path, chained so incoming → frames → streamEnd can never reorder. */
  private ctlChain = new Map<string, Promise<void>>();
  /** Live /rx subscribers' detach handles, by socket (dies with the instance, like the buffers). */
  private rxUnsub = new Map<WebSocket, () => void>();
  private finishing = new Set<Promise<void>>();
  private finishChains = new Map<string, Promise<void>>();
  private nextAlarm?: number;
  /** Outbound transcription sockets. Each audio frame re-holds them so a returned RPC cannot cancel the fetch. */
  private socketHolds = new Set<Promise<unknown>>();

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
    this.streaming = env.ELEVENLABS_API_KEY
      ? new ElevenLabsRealtimeTranscriber(env.ELEVENLABS_API_KEY, {
          languages,
          connect: (url, headers) =>
            connectOutbound(url, headers, (p) => {
              this.socketHolds.add(p);
              void Promise.resolve(p).finally(() => this.socketHolds.delete(p));
              this.ctx.waitUntil(p);
            }),
        })
      : undefined;

    this.batchTranscriber = transcriber;
    this.transcriptions = new TranscriptionQueue({
      transcriber,
      log,
      context: (id) => this.messageContext(id),
      load: async (id) => this.loadR2Wav(await this.messages.audioPath(id)),
      save: (id, status, text) => this.saveTranscript(id, status, text, "message"),
    });
    this.liveTranscriptions = new TranscriptionQueue({
      transcriber,
      log,
      context: (id) => this.utteranceContext(id),
      load: async (id) => this.loadR2Wav(await this.liveLog.utterancePath(id)),
      save: (id, status, text) => this.saveTranscript(id, status, text, "utterance"),
    });

    this.live = new LiveState({
      graceMs: num(env.LIVE_GRACE_MS, 5_000),
      setTimer,
      clearTimer,
      onLatch: (by, w, on) => {
        const e: ServerEvent = { type: "latch", by, with: w, on };
        this.keep(this.emitBoth(by, w, e));
        this.keep(this.userStub(by).ctlSend({ type: "latch", by, with: w, on }));
        this.keep(this.userStub(w).ctlSend({ type: "latch", by, with: w, on }));
      },
      onOpened: (a, b, at) => {
        const id = this.liveLog.open(a, b, at); // sync id, queued insert (design §6)
        log(`[live] stretch ${id} ${a} ↔ ${b} open`);
        this.emitStretch(id);
        return id;
      },
      onClosed: (id, _a, _b, at) => {
        const p = (async () => {
          await this.persistLive();
          await this.liveLog.close(id, at);
          log(`[live] stretch ${id} closed`);
          this.emitStretch(id);
          this.maybeFinish(id);
        })()
          .catch((e) => log(`[live] close ${id} FAILED ${e}`))
          .finally(() => this.finishing.delete(p));
        this.finishing.add(p);
        this.ctx.waitUntil(p);
      },
    });

    // A hibernated /rx socket outlives the isolate; its buffer did not. Re-subscribe it: the
    // message is usually gone (unknown_msg → the phone reconnects), or the tail still streams.
    for (const ws of this.ctx.getWebSockets("rx")) {
      const a = ws.deserializeAttachment() as RxAttachment;
      if (!a.closed) this.ctx.waitUntil(this.attachRx(ws, a.deviceId, a.msgId));
    }

    // Latches and the open stretch live in storage. A cold start used to close every open stretch
    // in D1, so a quiet call came back as a normal voice message.
    const saved = await this.ctx.storage.get<LiveSnapshot>("live");
    if (saved) this.live.hydrate(saved);
    this.armGrace();
    const snap = this.live.snapshot();
    if (saved || snap.latches.length > 0 || snap.open.length > 0) await this.persistLive();
    const keep = new Set(snap.open.map((s) => s.id));
    const members = this.pairMembers();
    // A cold PairDO used to sweep every pair's pending work. Only this pair's rows are ours.
    if (!members) return;
    await this.liveLog.closeAbandoned({ keep, a: members.a, b: members.b }).catch((e) => log(`[live] startup close FAILED ${e}`));
    const scope = { a: members.a, b: members.b };
    this.ctx.waitUntil(
      (async () => {
        const ids = await this.liveLog.pendingUtterances(scope);
        for (const id of ids) this.liveTranscriptions.enqueue(id);
        for (const id of await this.liveLog.pendingStretches(scope)) this.maybeFinish(id);
        for (const id of await this.messages.pendingTranscripts(scope)) this.transcriptions.enqueue(id);
      })().catch((e) => log(`[live] startup requeue FAILED ${e}`)),
    );
  }

  /** `idFromName` is `a|b` with a < b. Unknown name: do not touch other pairs' stretches. */
  private pairMembers(): { a: string; b: string } | undefined {
    const name = this.ctx.id.name;
    if (!name) return undefined;
    const i = name.indexOf("|");
    if (i <= 0 || i === name.length - 1) return undefined;
    return { a: name.slice(0, i), b: name.slice(i + 1) };
  }

  private async persistLive(): Promise<void> {
    await this.ctx.storage.put("live", this.live.snapshot());
  }

  /** Fire due grace closes and re-arm the single alarm for the next one. */
  private armGrace(): void {
    const next = this.live.sweepGrace();
    if (next !== undefined) this.maybeAlarm(next);
  }

  /** An RPC that must outlive the handler. workerd cancels a bare promise when the handler returns. */
  private keep(p: Promise<unknown>): void {
    this.ctx.waitUntil(p.catch(() => {}));
  }

  /** The ElevenLabs socket was opened on an earlier request. Hold it again on this one. */
  private holdSockets(): void {
    for (const p of this.socketHolds) this.ctx.waitUntil(p);
  }

  // ─── the alarm backstop (stretch grace, retention sweep) ───────────────────────────────────

  private maybeAlarm(dueAt: number): void {
    if (this.nextAlarm === undefined || dueAt < this.nextAlarm) {
      this.nextAlarm = dueAt;
      void this.ctx.storage.setAlarm(dueAt).catch(() => {});
    }
  }

  /** A telemetry mark must outlive the event that produced it. */
  private mark(msgId: string, patch: Record<string, unknown>): void {
    this.ctx.waitUntil(this.env.TELEMETRY_DO.get(this.env.TELEMETRY_DO.idFromName("global")).server(msgId, patch).catch(() => {}));
  }

  async alarm(): Promise<void> {
    await this.ensure();
    this.store.sweep(); // 10-minute retention; one sweep per activity burst
    // ensure() may have armed a grace alarm. Drop that bookkeeping and re-scan, the same way
    // UserDO does: a passing alarm must not forget a deadline that is still in the future.
    this.nextAlarm = undefined;
    this.armGrace();
    await this.persistLive();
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
            this.keep(this.userStub(deviceId).onRxConnected(deviceId, msgId));
            this.mark(msgId, { rxAccepted: Date.now() });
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
    const toHere = await this.userStub(m.to).isHere().catch(() => false);
    // Live is decided before the send. A failed send, or a receiver who is here but does not take
    // a stream number (they play over /rx), still falls back when they leave — keyed on this flag,
    // not on whether a stream number was assigned.
    const d: InFlight = { from: m.from, to: m.to, framesIn: 0, live: m.fromHere && toHere };
    if (d.live && m.mode === "live") d.stretchId = this.live.stretchBetween(m.from, m.to);
    // Latched talk is transcript-only: no messages row (fallBackToCold inserts one if the
    // receiver leaves or the live send fails). Everything else has its row before any wake (design §8).
    if (!d.stretchId) {
      await this.messages.started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: Date.now() });
    }
    console.log(`[tx] ${m.msgId} start ${m.from} → ${m.to}${d.live ? (d.stretchId ? " (live, latched)" : " (live)") : ""}`);
    // The transcript session opens before any audio moves, so the text starts flowing with the
    // first word. The callback reads d.stretchId live: a fallback clears it and later partials
    // become message transcripts. Speech hints come from D1; delivery does not wait on them.
    if (this.streaming && m.codec === "pcm16/16000") {
      const ctx = await this.speechContextOf(m.from, m.to, d.stretchId !== undefined).catch(() => undefined);
      d.transcript = this.streaming.open(
        (text) => {
          const startedAt = this.store.get(m.msgId)?.startedAt ?? Date.now();
          const e: ServerEvent = d.stretchId
            ? { type: "utterance", stretchId: d.stretchId, utterance: { id: m.msgId, speaker: m.from, startedAt, endedAt: Date.now(), text, status: "pending" } }
            : { type: "transcript", msgId: m.msgId, status: "partial", text };
          // The socket task awaits this. waitUntil as well, for a callback that isn't on that task.
          const p = this.emitBoth(m.from, m.to, e).catch((err) => console.log(`[stream] partial ${m.msgId} FAILED ${err}`));
          try {
            this.ctx.waitUntil(p);
          } catch {
            // The invocation that opened the socket has finished. The socket lifetime is awaiting p.
          }
          return p;
        },
        ctx,
      );
    }
    if (!d.stretchId) {
      this.keep(this.emitBoth(m.from, m.to, { type: "message", phase: "started", msgId: m.msgId, from: m.from, to: m.to, at: Date.now() }));
    }
    // Set before any fallback: fallBack deletes the entry, and a later set would resurrect it.
    this.inFlight.set(m.msgId, d);
    if (d.live) {
      const r = await this.userStub(m.to).liveIncoming({ msgId: m.msgId, from: m.from, senderName: m.senderName, serverSentAt: Date.now() });
      // receiverLeft may have fallen back during the send. Don't stream, and don't queue again.
      if (d.live) {
        if (r.sent) {
          d.streamNo = r.stream ?? undefined; // null stream: the receiver replays over /rx until they leave
          this.mark(m.msgId, { pushSent: Date.now(), pushVia: "live" });
        } else await this.fallBackToCold(m.msgId, d);
      }
    } else this.keep(this.userStub(m.to).enqueue(m.to, m.msgId));
    this.holdSockets();
    this.maybeAlarm(Date.now() + 60_000); // one retention sweep per activity burst
    return { ok: true };
  }

  async append(msgId: string, bytes: Uint8Array): Promise<void> {
    await this.appendFrames(msgId, [bytes]);
  }

  /**
   * Store every frame (the recording, and any /rx subscriber), then forward the whole batch to the
   * receiver in one ctl RPC. A batch that crosses the steady-sample frame still marks it once.
   */
  async appendFrames(msgId: string, list: Uint8Array[]): Promise<void> {
    if (list.length === 0) return;
    await this.ensure();
    this.holdSockets();
    const d = this.inFlight.get(msgId);
    const wire: Uint8Array[] = [];
    for (const bytes of list) {
      // Copy: an RPC-transferred buffer can be detached once this event ends, and the store keeps
      // these bytes for every later replay — they must be ours.
      const owned = new Uint8Array(bytes);
      this.store.append(msgId, owned); // local /rx subscribers get it from the store
      if (!d) continue;
      if (d.transcript) {
        const f = decodeFrame(owned);
        if (f.seq > (d.lastSeq ?? -1)) {
          d.lastSeq = f.seq;
          d.transcript.push(f.payload);
        }
      }
      if (d.streamNo !== undefined) wire.push(encodeStreamFrame(d.streamNo, owned));
    }
    if (!d || d.streamNo === undefined || wire.length === 0) return;
    const sent = await this.ctlWrite(d.to, () => this.userStub(d.to).ctlBytesMany(wire));
    if (!sent) {
      await this.fallBackToCold(msgId, d);
      return;
    }
    const before = d.framesIn;
    d.framesIn += wire.length;
    if (before < STEADY_SAMPLE_FRAME && d.framesIn >= STEADY_SAMPLE_FRAME) {
      this.mark(msgId, { steadyFrameAt: Date.now() });
    }
  }

  async end(msgId: string, truncated: boolean): Promise<void> {
    await this.ensure();
    this.holdSockets();
    const d = this.inFlight.get(msgId);
    this.inFlight.delete(msgId);
    this.store.end(msgId, truncated);
    // They may have left before receiverLeft looked: this entry is already gone from the map, so
    // the leave path never sees it. Queue it now. A receiver who is still here stays on the live path.
    if (d?.live && !(await this.userStub(d.to).isHere().catch(() => false))) await this.fallBackToCold(msgId, d);
    // The live stream over the receiver's /ctl is over, right after the last forwarded frame.
    if (d?.streamNo !== undefined) {
      await this.ctlWrite(d.to, () => this.userStub(d.to).streamEnd(d.streamNo!, msgId, truncated).then(() => true));
    }
    const m = this.store.get(msgId);
    const transcript = d?.transcript;
    if (d) d.transcript = undefined;
    console.log(`[tx] ${msgId} end${truncated ? " (truncated)" : ""} frames=${m?.frames.length}${d?.stretchId ? " (live)" : ""}`);
    if (!m) return transcript?.abort();
    if (d?.stretchId) {
      // Latched talk: a transcript-only utterance of the stretch (live talk spec §6.3).
      if (m.frames.length === 0 || m.codec !== "pcm16/16000") return transcript?.abort();
      const stretchId = d.stretchId;
      try {
        await this.liveLog.addUtterance({ id: msgId, stretchId, speaker: m.from, startedAt: m.startedAt, endedAt: m.endedAt ?? Date.now(), pcm: framesToPcm(m.frames) });
        if (transcript) this.ctx.waitUntil(this.settleStream(msgId, transcript, "utterance"));
        else {
          this.liveTranscriptions.enqueue(msgId);
          this.ctx.waitUntil(this.liveTranscriptions.idle());
        }
      } catch (e) {
        transcript?.abort();
        console.log(`[live] utterance ${msgId} FAILED ${e}`);
      }
      return;
    }
    // The message path: persist; the receiver's queue learns the end (no waiting for the row).
    this.keep(this.userStub(m.to).onMessageEnded(msgId));
    // A store failure is not an empty message. Bun logs it and emits nothing; discarded is only for
    // a row the store itself refused (zero audio, no photo).
    let saved: { kept: boolean; durationMs: number };
    try {
      saved = await this.messages.ended(m);
    } catch (e) {
      console.log(`[history] ${msgId} FAILED ${e}`);
      transcript?.abort();
      return;
    }
    const { kept, durationMs } = saved;
    const e: ServerEvent = kept
      ? { type: "message", phase: "ended", msgId, from: m.from, to: m.to, at: Date.now(), durationMs }
      : { type: "message", phase: "discarded", msgId, from: m.from, to: m.to, at: Date.now() };
    this.keep(this.emitBoth(m.from, m.to, e));
    if (kept) {
      this.keep(this.userStub(m.to).onKept(msgId));
      const row = await this.messages.get(msgId);
      const pending = row?.transcriptStatus === "pending";
      if (transcript && pending) this.ctx.waitUntil(this.settleStream(msgId, transcript, "message"));
      else if (pending) {
        // The queue's drain is async work started here; keep the event alive until it settles.
        this.transcriptions.enqueue(msgId);
        this.ctx.waitUntil(this.transcriptions.idle());
      }
      else if (transcript) transcript.abort();
    } else {
      transcript?.abort();
    }
  }

  /**
   * Once the audio has ended: the streamed text was only for showing it live. The saved transcript
   * comes from a final pass over the whole recording (more accurate: it hears every word in
   * context), or the stream's final text if that pass fails. If the stream itself failed, the batch
   * queue transcribes the saved audio. The settle outlives this event via waitUntil.
   */
  private async settleStream(msgId: string, transcript: LiveTranscript, kind: "message" | "utterance"): Promise<void> {
    try {
      const streamed = await transcript.finish();
      const audio = kind === "message" ? await this.loadR2Wav(await this.messages.audioPath(msgId)) : await this.loadR2Wav(await this.liveLog.utterancePath(msgId));
      const ctx = kind === "message" ? await this.messageContext(msgId) : await this.utteranceContext(msgId);
      const transcriber = (await this.transcriber()) ?? undefined;
      let final: string | undefined;
      if (transcriber && audio) {
        final = await transcriber.transcribe(audio.bytes, audio.mime, ctx).catch((err) => {
          console.log(`[transcribe] ${msgId} final pass FAILED ${err}; keeping the streamed text`);
          return undefined;
        });
      }
      await this.saveTranscript(msgId, "done", final?.trim() || streamed, kind);
    } catch (err) {
      console.log(`[stream] ${msgId} FAILED ${err}; transcribing the saved audio instead`);
      (kind === "message" ? this.transcriptions : this.liveTranscriptions).enqueue(msgId);
    }
  }

  /** The batch transcriber, rebuilt on demand (it rides the OPENAI_API_KEY). */
  private transcriber() {
    return (this.init ?? this.initialize()).then(() => this.batchTranscriber);
  }

  private batchTranscriber?: import("../../../src/transcribe").Transcriber;

  private async messageContext(id: string): Promise<SpeechContext | undefined> {
    const r = await this.messages.get(id);
    return r ? this.speechContextOf(r.from, r.to, false) : undefined;
  }

  private async utteranceContext(id: string): Promise<SpeechContext | undefined> {
    const p = await this.liveLog.utteranceParties(id);
    return p ? this.speechContextOf(p.speaker, p.other, true) : undefined;
  }

  private async speechContextOf(from: string, to: string, live: boolean): Promise<SpeechContext> {
    const users = new D1UserStore(this.env.DB);
    const [ua, ub, fa, fb] = await Promise.all([users.byId(from), users.byId(to), users.friendsOf(from), users.friendsOf(to)]);
    const a = ua?.name ?? "";
    const b = ub?.name ?? "";
    return {
      prompt: live ? `A live voice conversation between two friends, ${a} and ${b}.` : `A voice message from ${a} to their friend ${b}.`,
      keywords: [a, b, ...[...fa, ...fb].map((f) => f.name)],
    };
  }

  /** Saves a transcript and tells both people (the message and utterance event shapes). */
  private async saveTranscript(id: string, status: "done" | "failed" | "none", text: string | undefined, kind: "message" | "utterance"): Promise<void> {
    if (kind === "message") {
      await this.messages.setTranscript(id, status, text);
      const row = await this.messages.get(id);
      if (!row) return;
      await this.emitBoth(row.from, row.to, { type: "transcript", msgId: id, status, text });
      return;
    }
    const stretchId = await this.liveLog.setUtterance(id, status, text);
    if (!stretchId) return;
    const s = await this.liveLog.get(stretchId);
    const utterance = s?.utterances.find((u) => u.id === id);
    if (s && utterance) {
      await this.emitBoth(s.a, s.b, { type: "utterance", stretchId, utterance });
    }
    this.maybeFinish(stretchId);
  }

  /** A latch request; the caller's UserDO has already checked friendship and both sides here. */
  async latch(by: string, withId: string, on: boolean): Promise<void> {
    await this.ensure();
    this.live.latch(by, withId, on);
    await this.liveLog.flushed();
    await this.persistLive();
  }

  /** Presence lost: drop this person's latch and any latch on them. No-op when this pair has neither. */
  async release(user: string): Promise<void> {
    await this.ensure();
    this.live.release(user);
    await this.liveLog.flushed();
    await this.persistLive();
  }

  /** GET /friends reads this. Latches survive eviction because they were stored. */
  async presenceFor(me: string, friend: string): Promise<{ theirLatch: boolean; myLatch: boolean }> {
    await this.ensure();
    return {
      theirLatch: this.live.latchedWith(friend) === me,
      myLatch: this.live.latchedWith(me) === friend,
    };
  }

  /** The receiver left (presence lost) while a live stream was in flight: the cold path takes over. */
  async receiverLeft(user: string): Promise<void> {
    await this.ensure();
    for (const [msgId, d] of [...this.inFlight]) {
      if (d.to === user) await this.fallBackToCold(msgId, d);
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

  /** The live send failed, or the receiver left. Queue the audio from frame 0.
   *  Returns immediately when this delivery was never live, so a cold message is not queued twice.
   *  A here-but-not-streaming receiver (no stream number, playing over /rx) is still live. */
  private async fallBackToCold(msgId: string, d: InFlight): Promise<void> {
    this.inFlight.delete(msgId);
    const m = this.store.get(msgId);
    if (!m || !d.live) return;
    d.live = false; // synchronous, before any await, so a second call cannot enqueue again
    const wasStretch = d.stretchId !== undefined;
    d.streamNo = undefined;
    d.stretchId = undefined; // it becomes a normal message, with its audio kept
    console.log(`[live] ${msgId}: ${m.to} left; falling back to the cold path`);
    if (wasStretch) {
      await this.messages.started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: m.startedAt });
      await this.emitBoth(m.from, m.to, { type: "message", phase: "started", msgId: m.msgId, from: m.from, to: m.to, at: Date.now() });
    }
    await this.userStub(m.to).enqueue(m.to, m.msgId);
    if (m.endedAt !== undefined) await this.userStub(m.to).onMessageEnded(m.msgId);
  }

  private async emitBoth(x: string, y: string, e: ServerEvent): Promise<void> {
    const jobs = [this.userStub(x).emit(e).catch(() => {})];
    if (y !== x) jobs.push(this.userStub(y).emit(e).catch(() => {}));
    await Promise.all(jobs);
  }

  private emitStretch(id: string): void {
    this.keep(
      (async () => {
        const s = await this.liveLog.get(id);
        if (!s) return;
        await this.emitBoth(s.a, s.b, { type: "live", stretch: s });
      })().catch((e) => console.log(`[live] stretch ${id} FAILED ${e}`)),
    );
  }

  /** Serialized per stretch: two callers (the last utterance's save and the stretch close) could
   *  otherwise both pass readyToFinish and summarize twice. */
  private maybeFinish(id: string): void {
    const prev = this.finishChains.get(id) ?? Promise.resolve();
    const job = prev.then(() => this.doMaybeFinish(id));
    this.finishChains.set(id, job);
    this.finishing.add(job);
    this.ctx.waitUntil(
      job.finally(() => {
        if (this.finishChains.get(id) === job) this.finishChains.delete(id);
        this.finishing.delete(job);
      }),
    );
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
    if (!long || !this.env.DEEPINFRA_API_KEY || !text) {
      this.emitStretch(id);
      return;
    }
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
