// Relay HTTP + WebSocket server (spec §5.1). All routes require the shared dev secret.
import type { ServerWebSocket } from "bun";
import { createApi, type AssetLoader, type TranslationJobs } from "./api";
import { openDb } from "./db";
import type { MessageLog } from "./history";
import { BunMessageLog } from "./history.bun";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventHub, type ServerEvent } from "./events";
import type { UserStore, User } from "./users";
import { BunUserStore } from "./users.bun";
import { DeliveryQueue } from "./deliveryQueue";
import { ForbiddenError, MessageStore, type StoredMessage } from "./messageStore";
import { constantTimeEqual } from "./hash";
import { MetricsBook } from "./metrics";
import { decodeFrame, encodeStreamFrame, FRAME_HEADER_BYTES, parseControl, type ServerControl } from "./protocol";
import type { ControlChannel, WakeResult } from "./push/router";
import type { Registry } from "./registry";
import { BunRegistry } from "./registry.bun";
import { TranscriptionQueue, type SpeechContext, type Transcriber } from "./transcribe";
import { framesToPcm } from "./audio";
import { LiveState, SUMMARY_MIN_MS, transcriptText, type LiveLog } from "./live";
import { BunLiveLog } from "./liveLog.bun";
import { Presence, type ControlSink } from "./presence";
import { StreamNumbers } from "./streams";
import type { LiveTranscript, StreamingTranscriber } from "./realtime";
import { LiveVoiceTranslation, type VoiceTranslator } from "./liveTranslation";
import type { Summarizer } from "./summarize";

export interface Waker {
  wake(receiverId: string, m: StoredMessage): Promise<WakeResult>;
  notifyMissed(receiverId: string, n: { from: string; senderName: string; count: number }): Promise<void>;
  attachControl(deviceId: string, ch: ControlChannel): () => void;
}

export interface RelayOptions {
  voiceTranslator?: VoiceTranslator;
  port: number;
  hostname?: string;
  secret: string;
  router: Waker;
  registry?: Registry;
  metricsFile?: string;
  /** JSON-lines file for the phones' playback decisions (spec §6.7). Without it, decisions are accepted and dropped. */
  decisionsFile?: string;
  waitForStartMs?: number;
  /** End a message as truncated when its sender sends nothing for this long (half-open socket). Default 5000. */
  txIdleMs?: number;
  /** After a message ends without a played ack, wait this long for a late /played before sending a missed push. Default 30000. */
  missedGraceMs?: number;
  /** Delivery-queue end-ack fallback (ms). Default 5000. */
  endAckFallbackMs?: number;
  /** SQLite file for users/friends/messages. Default ":memory:". */
  dbPath?: string;
  /** Where audio files are kept. Default a fresh temp dir. */
  audioDir?: string;
  /** Speech-to-text backend. Without one, transcripts are saved as "none". */
  transcriber?: Transcriber;
  /** Transcribes while people talk, showing the text as it comes. Its final text is saved; if it fails, the
   *  batch `transcriber` runs on the saved audio instead. */
  streamingTranscriber?: StreamingTranscriber;
  /** Summaries of long live stretches (live talk spec §6.3). Without one, stretches have no summary. */
  summarizer?: Summarizer;
  /** Voice-message dubbing (the translation feature). Without it the translation routes 404. */
  translations?: TranslationJobs;
  /** Presence drops after this long without a ping on /ctl. Default 10000. */
  presenceTimeoutMs?: number;
  /** A live stretch closes this long after its last latch is released. Default 5000. */
  liveGraceMs?: number;
  log?: (line: string) => void;
}

export interface Relay {
  port: number;
  store: MessageStore;
  queue: DeliveryQueue;
  users: UserStore;
  hub: EventHub;
  messages: MessageLog;
  transcriptions: TranscriptionQueue;
  presence: Presence;
  live: LiveState;
  liveLog: LiveLog;
  liveTranscriptions: TranscriptionQueue;
  /** Resolves when no stretch is being finished (tests). */
  liveIdle(): Promise<void>;
  stop(): void;
}

type WsData =
  | {
      kind: "tx";
      deviceId: string;
      msgId?: string;
      ended?: boolean;
      idle?: ReturnType<typeof setTimeout>;
      /** Delivered straight to a receiver who is here, skipping the queue (live talk spec §6.2). */
      live?: boolean;
      /** Latched talk: an utterance of this stretch, kept as a transcript only. */
      stretchId?: string;
      /** Being transcribed as it's said (fed frame by frame, in seq order). */
      stream?: LiveTranscript;
      lastSeq?: number;
      /** The receiver (one call may roll several messages over this socket). */
      to?: string;
      /** Live audio goes to the receiver over its /ctl under this stream number, when it can take it. */
      streamNo?: number;
      translated?: boolean;
      /** Frames forwarded so far this message (samples the steady-delay mark mid-stream). */
      framesIn?: number;
      /** Frames stashed while a "start" is still in flight (its friendship check / speech context
       * await): ingested once the message exists, so no first word is ever dropped. */
      stash?: Uint8Array[];
      /** A "start" control is mid-flight on this socket; a second one is refused. */
      starting?: boolean;
    }
  | { kind: "rx"; deviceId: string; msgId: string; unsubscribe?: () => void; closed?: boolean }
  | { kind: "ctl"; deviceId: string; detach?: () => void; sink?: ControlSink }
  | { kind: "events"; userId?: string; unsubscribe?: () => void };

const jerr = (status: number, error: string) => Response.json({ error }, { status });

const sendJson = (ws: ServerWebSocket<WsData>, m: ServerControl): void => {
  ws.send(JSON.stringify(m));
};

export async function startRelay(opts: RelayOptions): Promise<Relay> {
  const log = opts.log ?? console.log;
  const store = new MessageStore({ waitForStartMs: opts.waitForStartMs });
  const db = openDb(opts.dbPath ?? ":memory:");
  const users = new BunUserStore(db);
  const hub = new EventHub();
  const audioDir = opts.audioDir ?? mkdtempSync(join(tmpdir(), "ping-audio-"));
  const messages = new BunMessageLog(db, audioDir);
  /** Serves a stored asset from the VPS disk (the Workers shell's twin reads R2 instead). */
  const serveFile: import("./api").AssetLoader = async (path, init) => {
    if (!path) return null;
    const f = Bun.file(path);
    if (!(await f.exists())) return null;
    return new Response(f, {
      headers: { "content-type": init.contentType, ...(init.cacheControl ? { "cache-control": init.cacheControl } : {}) },
    });
  };
  const voicePreferences = (id: string) => db.query("SELECT enabled, language FROM voice_translation_settings WHERE user_id=?").get(id) as { enabled: number; language: string } | null;
  const voiceStreams = new Map<string, { session: LiveVoiceTranslation; end(): void }>();
  const api = createApi({
    voiceTranslation: {
      available: !!opts.voiceTranslator && !!opts.streamingTranscriber,
      set: async (id, enabled, language) => {
        db.query("INSERT INTO voice_translation_settings VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled, language=excluded.language").run(id, enabled ? 1 : 0, language);
        if (!enabled) for (const [msgId, voice] of voiceStreams) {
          if (store.get(msgId)?.to === id) { voice.session.abort(); voice.end(); }
        }
      },
    },
    users,
    hub,
    messages,
    serveAsset: serveFile,
    translations: opts.translations,
    // The message's WAV as a Blob, for dubbing; the loadWav helper knows the VPS's files.
    loadAudio: async (msgId) => {
      const file = await loadWav(await messages.audioPath(msgId));
      return file ? new Blob([file.bytes], { type: file.mime }) : undefined;
    },
    presenceOf: (me, friend) => ({
      here: presence.isHere(friend),
      theirLatch: live.latchedWith(friend) === me,
      myLatch: live.latchedWith(me) === friend,
    }),
  });
  /** Hints for the transcriber: who is talking to whom, and names they're likely to say. Async: it
   * reads the user store, which is Promise-returning in both shells. */
  const speechContext = async (from: string, to: string, live: boolean): Promise<SpeechContext> => {
    const [ua, ub, fa, fb] = await Promise.all([users.byId(from), users.byId(to), users.friendsOf(from), users.friendsOf(to)]);
    const a = ua?.name ?? "";
    const b = ub?.name ?? "";
    const friends = [...fa, ...fb].map((f) => f.name);
    return {
      prompt: live ? `A live voice conversation between two friends, ${a} and ${b}.` : `A voice message from ${a} to their friend ${b}.`,
      keywords: [a, b, ...friends],
    };
  };
  const loadWav = async (path: string | undefined) => {
    if (!path) return undefined;
    const f = Bun.file(path);
    if (!(await f.exists())) return undefined;
    return { bytes: await f.bytes(), mime: "audio/wav" };
  };
  /** Where a message's or an utterance's audio, hints and transcript live. */
  type Job = {
    load(id: string): Promise<{ bytes: Uint8Array; mime: string } | undefined>;
    context(id: string): Promise<SpeechContext | undefined>;
    save(id: string, status: "done" | "failed" | "none", text?: string): Promise<void>;
    queue(): TranscriptionQueue;
  };
  const messageJob: Job = {
    load: (id) => messages.audioPath(id).then((p) => loadWav(p)),
    context: async (id) => {
      const r = await messages.get(id);
      return r ? speechContext(r.from, r.to, false) : undefined;
    },
    save: (id, status, text) => saveMessageTranscript(id, status, text),
    queue: () => transcriptions,
  };
  const utteranceJob: Job = {
    load: (id) => liveLog.utterancePath(id).then((p) => loadWav(p)),
    context: async (id) => {
      const p = await liveLog.utteranceParties(id);
      return p ? speechContext(p.speaker, p.other, true) : undefined;
    },
    save: (id, status, text) => saveUtteranceTranscript(id, status, text),
    queue: () => liveTranscriptions,
  };
  const transcriptions = new TranscriptionQueue({
    transcriber: opts.transcriber,
    log,
    context: (id) => messageJob.context(id),
    load: (id) => messageJob.load(id),
    save: (id, status, text) => saveMessageTranscript(id, status, text),
  });
  async function saveMessageTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void> {
    await messages.setTranscript(id, status, text);
    const row = await messages.get(id);
    if (!row) return;
    const e: ServerEvent = { type: "transcript", msgId: id, status, text };
    hub.emit(row.from, e);
    hub.emit(row.to, e);
  }
  const liveLog = new BunLiveLog(db, audioDir);
  const finishing = new Set<Promise<void>>();
  const emitStretch = async (id: string): Promise<void> => {
    try {
      const s = await liveLog.get(id);
      if (!s) return;
      hub.emit(s.a, { type: "live", stretch: s });
      hub.emit(s.b, { type: "live", stretch: s });
    } catch (e) {
      log(`[live] stretch ${id} FAILED ${e}`);
    }
  };
  // Once a stretch has ended and every utterance is transcribed: summarize long ones, then mark it done.
  // Serialized per stretch: with readyToFinish async, two callers (the last utterance's save and the
  // stretch close) could otherwise both pass the check and summarize twice. The jobs are tracked in
  // `finishing` so liveIdle() covers the whole chain, summary included.
  const finishChains = new Map<string, Promise<void>>();
  const maybeFinish = (id: string): void => {
    const prev = finishChains.get(id) ?? Promise.resolve();
    const job = prev.then(() => doMaybeFinish(id));
    finishChains.set(id, job);
    finishing.add(job);
    void job.finally(() => {
      if (finishChains.get(id) === job) finishChains.delete(id);
      finishing.delete(job);
    });
  };
  const doMaybeFinish = async (id: string): Promise<void> => {
    if (!(await liveLog.readyToFinish(id))) return;
    const s = await liveLog.get(id);
    if (!s) return;
    await liveLog.finish(id, null); // claim it, so a second caller doesn't summarize twice
    const long = s.endedAt !== null && s.endedAt - s.startedAt >= SUMMARY_MIN_MS;
    const names = new Map<string, string>();
    for (const u of s.utterances) if (!names.has(u.speaker)) names.set(u.speaker, (await users.byId(u.speaker))?.name ?? "Someone");
    const text = transcriptText(s, (u) => names.get(u) ?? "Someone");
    if (!long || !opts.summarizer || !text) return void emitStretch(id);
    let summary: string | null = null;
    try {
      summary = await opts.summarizer.summarize(text);
    } catch (e) {
      log(`[summary] ${id} FAILED ${e}`);
    }
    await liveLog.finish(id, summary);
    await emitStretch(id);
  };
  const liveTranscriptions = new TranscriptionQueue({
    transcriber: opts.transcriber,
    log,
    context: (id) => utteranceJob.context(id),
    load: (id) => utteranceJob.load(id),
    save: (id, status, text) => saveUtteranceTranscript(id, status, text),
  });
  async function saveUtteranceTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void> {
    const stretchId = await liveLog.setUtterance(id, status, text);
    if (!stretchId) return;
    const s = await liveLog.get(stretchId);
    const utterance = s?.utterances.find((u) => u.id === id);
    if (s && utterance) {
      const e: ServerEvent = { type: "utterance", stretchId, utterance };
      hub.emit(s.a, e);
      hub.emit(s.b, e);
    }
    maybeFinish(stretchId);
  }
  /**
   * Once the audio has ended: the streamed text was only for showing it live. The saved transcript comes from
   * a final pass over the whole recording (more accurate: it hears every word in context), or the stream's
   * final text if that pass fails. If the stream itself failed, the queue transcribes the saved audio.
   */
  const settleStream = (id: string, stream: LiveTranscript, job: Job) =>
    stream
      .finish()
      .then(
        async (streamed) => {
          const voice = voiceStreams.get(id);
          if (voice) void voice.session.finish(streamed).finally(() => voice.end());
          const final = await finalPass(id, job).catch((err) => {
            log(`[transcribe] ${id} final pass FAILED ${err}; keeping the streamed text`);
            return undefined;
          });
          job.save(id, "done", final || streamed);
        },
        (err) => {
          voiceStreams.get(id)?.end();
          log(`[stream] ${id} FAILED ${err}; transcribing the saved audio instead`);
          job.queue().enqueue(id);
        },
      )
      .catch((err) => log(`[stream] ${id} SAVE FAILED ${err}`));
  const finalPass = async (id: string, job: Job): Promise<string | undefined> => {
    if (!opts.transcriber) return undefined;
    const file = await job.load(id);
    if (!file) return undefined;
    return (await opts.transcriber.transcribe(file.bytes, file.mime, await job.context(id))).trim() || undefined;
  };

  // Live deliveries still streaming, by msgId: if the receiver leaves, they fall back to the cold path.
  const liveInFlight = new Map<string, Extract<WsData, { kind: "tx" }>>();
  const presence: Presence = new Presence({
    timeoutMs: opts.presenceTimeoutMs,
    onChange: (id, here) => {
      log(`[presence] ${id} ${here ? "here" : "gone"}`);
      void users
        .friendsOf(id)
        .then((friends) => {
          for (const f of friends) hub.emit(f.id, { type: "presence", friendId: id, here });
        })
        .catch((e) => log(`[presence] friends of ${id} FAILED ${e}`));
      if (here) return;
      live.release(id);
      for (const d of [...liveInFlight.values()]) {
        const m = d.msgId ? store.get(d.msgId) : undefined;
        if (m && m.to === id) fallBackToCold(d);
      }
    },
  });
  const live: LiveState = new LiveState({
    graceMs: opts.liveGraceMs,
    onLatch: (by, w, on) => {
      const e: ServerEvent = { type: "latch", by, with: w, on };
      for (const u of [by, w]) {
        hub.emit(u, e);
        presence.send(u, { type: "latch", by, with: w, on });
      }
    },
    onOpened: (a, b, at) => {
      const id = liveLog.open(a, b, at);
      log(`[live] stretch ${id} ${a} ↔ ${b} open`);
      void emitStretch(id);
      return id;
    },
    onClosed: (id, _a, _b, at) => {
      // The close must land before maybeFinish's readyToFinish can pass; liveIdle() waits on `finishing`.
      const p = liveLog
        .close(id, at)
        .then(async () => {
          log(`[live] stretch ${id} closed`);
          await emitStretch(id);
          maybeFinish(id);
        })
        .catch((e) => log(`[live] close ${id} FAILED ${e}`))
        .finally(() => finishing.delete(p));
      finishing.add(p);
    },
  });

  const registry = opts.registry ?? new BunRegistry();
  const metrics = new MetricsBook(opts.metricsFile, log);

  // Messages whose delivery failed before the relay knew whether they have any audio. A missed push is only
  // sent once the message turns out to be kept (a zero-frame message is discarded and must never notify).
  const missedCandidates = new Set<string>();
  // Pending missed pushes after a no_ack, by msgId, so a late /held can cancel one.
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const missedGraceMs = opts.missedGraceMs ?? 30_000;
  // Messages already announced as held (insertion order, capped), so a repeated /held never re-emits.
  const heldIds = new Set<string>();
  const HELD_IDS_CAP = 1000;
  const notifyMissed = async (msgId: string): Promise<void> => {
    try {
      const row = await messages.get(msgId);
      if (!row || row.endedAt === null || row.heard) return;
      await messages.markMissed(msgId);
      const senderName = (await users.byId(row.from))?.name ?? store.get(msgId)?.senderName ?? row.from;
      const count = await messages.unheardFrom(row.to, row.from);
      await opts.router.notifyMissed(row.to, { from: row.from, senderName, count });
    } catch (e) {
      log(`[missed] ${msgId} FAILED ${e}`);
    }
  };
  const considerMissed = async (msgId: string): Promise<void> => {
    try {
      const row = await messages.get(msgId);
      if (!row) return;
      if (row.endedAt === null) missedCandidates.add(msgId);
      else await notifyMissed(msgId);
    } catch (e) {
      log(`[missed] ${msgId} FAILED ${e}`);
    }
  };

  const queue = new DeliveryQueue({
    log,
    endAckFallbackMs: opts.endAckFallbackMs,
    onFinished: (_receiverId, msgId, reason) => {
      // Held: the phone posted its own notification, which replaces the missed push (spec §6.4).
      if (reason === "played" || reason === "held") return;
      if (reason === "no_ack") {
        // The receiver was connected: give a slow player time to report /played or /held before calling it missed.
        const t = setTimeout(() => {
          graceTimers.delete(msgId);
          void considerMissed(msgId);
        }, missedGraceMs);
        clearTimeout(graceTimers.get(msgId));
        graceTimers.set(msgId, t);
        return;
      }
      void considerMissed(msgId);
    },
    deliver: (receiverId, msgId) => {
      const m = store.get(msgId);
      if (!m) return;
      opts.router
        .wake(receiverId, m)
        .then((r) => {
          metrics.server(msgId, { pushSent: r.sentAt, pushVia: r.via });
          const failed = r.via === "none" || (r.status !== undefined && (r.status < 200 || r.status >= 300));
          if (failed) queue.onUndeliverable(receiverId, msgId);
          log(`[wake] ${msgId} → ${receiverId} via=${r.via}${r.status ? ` status=${r.status}` : ""}${r.error ? ` error=${r.error}` : ""}`);
        })
        .catch((e) => {
          log(`[wake] ${msgId} → ${receiverId} FAILED ${e}`);
          queue.onUndeliverable(receiverId, msgId);
        });
    },
  });

  const txIdleMs = opts.txIdleMs ?? 5_000;
  const streams = new StreamNumbers();
  /** The frame whose arrival the relay timestamps for the steady mid-sentence delay (2 s in). */
  const STEADY_SAMPLE_FRAME = 100;
  /** Frames held while a "start" is still in flight: 5 s of audio at 50 frames/s, far beyond any
   * healthy await; past it the message truncates on idle anyway. */
  const STASH_CAP = 250;

  /** Streams the text-so-far to both people: a message's bubble, or an utterance line in the open stretch. */
  const openStream = (msgId: string, from: string, to: string, stretchId: string | undefined, ctx: SpeechContext): LiveTranscript =>
    opts.streamingTranscriber!.open((text) => {
      voiceStreams.get(msgId)?.session.text(text);
      const startedAt = store.get(msgId)?.startedAt ?? Date.now();
      const e: ServerEvent = stretchId
        ? { type: "utterance", stretchId, utterance: { id: msgId, speaker: from, startedAt, endedAt: Date.now(), text, status: "pending" } }
        : { type: "transcript", msgId, status: "partial", text };
      hub.emit(from, e);
      hub.emit(to, e);
    }, ctx);

  /** One binary frame into the buffer, the live forwarder and the streaming transcript. */
  const ingestFrame = (d: Extract<WsData, { kind: "tx" }>, bytes: Uint8Array): void => {
    if (bytes.length < FRAME_HEADER_BYTES) return;
    store.append(d.msgId!, bytes);
    if (d.stream) {
      const f = decodeFrame(bytes);
      if (f.seq > (d.lastSeq ?? -1)) {
        d.lastSeq = f.seq;
        d.stream.push(f.payload);
      }
    }
    // Streaming over the receiver's /ctl: forward as it arrives, so the receiver plays it live without
    // opening a socket (the store still buffers everything for fallback and history).
    if (d.live && d.streamNo !== undefined && !d.translated) {
      if (!presence.sendBytes(d.to!, encodeStreamFrame(d.streamNo, bytes))) fallBackToCold(d);
      else {
        d.framesIn = (d.framesIn ?? 0) + 1;
        if (d.framesIn === STEADY_SAMPLE_FRAME) metrics.server(d.msgId!, { steadyFrameAt: Date.now() });
      }
    }
  };

  const endTx = (data: Extract<WsData, { kind: "tx" }>, truncated: boolean) => {
    clearTimeout(data.idle);
    // Frames that arrived while the start was still in flight (see the start handler): ingest them
    // before ending, so a fast press → release still carries everything it said.
    const stash = data.stash;
    data.stash = undefined;
    if (stash && data.msgId) for (const b of stash) ingestFrame(data, b);
    if (!data.msgId || data.ended) return;
    data.ended = true;
    const msgId = data.msgId;
    liveInFlight.delete(msgId);
    // The live stream over the receiver's /ctl is over (all its frames were sent). Sent before the async
    // end work, right after the last forwarded frame, so the receiver can finish playback promptly.
    const streamNo = data.streamNo;
    data.streamNo = undefined;
    if (streamNo !== undefined && data.live && !data.translated) presence.send(data.to!, { type: "streamEnd", stream: streamNo, msgId, truncated });
    store.end(msgId, truncated);
    queue.onMessageEnded(msgId);
    if (!data.stretchId) queue.setTransmitting(data.deviceId, false);
    const m = store.get(msgId);
    const stream = data.stream;
    data.stream = undefined;
    log(`[tx] ${msgId} end${truncated ? " (truncated)" : ""} frames=${m?.frames.length}${data.stretchId ? " (live)" : ""}`);
    if (!m) return stream?.abort();
    if (data.stretchId) {
      // Latched talk: a transcript-only utterance of the stretch (live talk spec §6.3).
      if (m.frames.length === 0 || m.codec !== "pcm16/16000") return stream?.abort();
      const stretchId = data.stretchId;
      liveLog
        .addUtterance({ id: msgId, stretchId, speaker: m.from, startedAt: m.startedAt, endedAt: m.endedAt ?? Date.now(), pcm: framesToPcm(m.frames) })
        .then(() => {
          if (stream) settleStream(msgId, stream, utteranceJob);
          else liveTranscriptions.enqueue(msgId);
        })
        .catch((err) => {
          stream?.abort();
          log(`[live] utterance ${msgId} FAILED ${err}`);
        });
      return;
    }
    // Persisting is async; the delivery queue above must not wait for it.
    messages
      .ended(m)
      .then(async ({ kept, durationMs }) => {
        if (missedCandidates.delete(msgId) && kept) void notifyMissed(msgId);
        const e: ServerEvent = kept
          ? { type: "message", phase: "ended", msgId, from: m.from, to: m.to, at: Date.now(), durationMs }
          : { type: "message", phase: "discarded", msgId, from: m.from, to: m.to, at: Date.now() };
        hub.emit(m.from, e);
        hub.emit(m.to, e);
        if (kept && (await messages.get(msgId))?.transcriptStatus === "pending") {
          if (stream) settleStream(msgId, stream, messageJob);
          else transcriptions.enqueue(msgId);
        } else stream?.abort();
      })
      .catch((err) => {
        stream?.abort();
        missedCandidates.delete(msgId);
        log(`[history] ${msgId} FAILED ${err}`);
      });
  };

  // The sender's mic produces a frame every 20 ms, so silence on the socket means the network is gone.
  // Without this, a half-open TCP connection would hold the receiver's queue until Bun's 120 s idle timeout.
  const armTxIdle = (data: Extract<WsData, { kind: "tx" }>) => {
    clearTimeout(data.idle);
    data.idle = setTimeout(() => {
      log(`[tx] ${data.msgId} no frames for ${txIdleMs} ms`);
      endTx(data, true);
    }, txIdleMs);
  };

  // The receiver left while live audio was streaming to it (live talk spec §5.3, §6.2): deliver the rest the
  // cold way. The relay buffered it from frame 0, so the whole utterance arrives (words heard live may repeat).
  const fallBackToCold = (d: Extract<WsData, { kind: "tx" }>) => {
    const m = d.msgId ? store.get(d.msgId) : undefined;
    if (!m || !d.live) return;
    liveInFlight.delete(m.msgId);
    voiceStreams.get(m.msgId)?.session.abort();
    voiceStreams.get(m.msgId)?.end();
    d.live = false;
    // Its frames stopped going over the receiver's /ctl; the cold path replays them from frame 0 over /rx.
    d.streamNo = undefined;
    if (d.stretchId) {
      d.stretchId = undefined; // it becomes a normal message, with its audio kept
      void messages
        .started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: m.startedAt })
        .catch((e) => log(`[history] ${m.msgId} fallback row FAILED ${e}`));
      const started: ServerEvent = { type: "message", phase: "started", msgId: m.msgId, from: m.from, to: m.to, at: Date.now() };
      hub.emit(m.from, started);
      hub.emit(m.to, started);
    }
    log(`[live] ${m.msgId}: ${m.to} left; falling back to the cold path`);
    queue.enqueue(m.to, m.msgId);
    if (m.endedAt !== undefined) queue.onMessageEnded(m.msgId);
  };

  const expected = new TextEncoder().encode(opts.secret);
  const authed = (req: Request, url: URL) => {
    const given = new TextEncoder().encode(req.headers.get("x-ping-secret") ?? url.searchParams.get("secret") ?? "");
    return constantTimeEqual(given, expected);
  };

  const bearer = async (req: Request, url: URL): Promise<User | undefined> => {
    const h = req.headers.get("authorization");
    const t = h?.startsWith("Bearer ") ? h.slice(7).trim() : (url.searchParams.get("token") ?? "");
    return t ? await users.byToken(t) : undefined;
  };

  const body = async (req: Request) => {
    try {
      return (await req.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

  // Spec §6.7: one record per wake, appended as a JSON line for later review and training.
  const DECISION_MAX_BYTES = 16 * 1024;
  const decision = async (req: Request, me: User | undefined): Promise<Response> => {
    if (!me) return jerr(401, "unauthorized");
    if (Number(req.headers.get("content-length") ?? 0) > DECISION_MAX_BYTES) return jerr(413, "too_large");
    // Stream it: a chunked body has no Content-Length, so stop reading as soon as it passes the cap.
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = req.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > DECISION_MAX_BYTES) {
          reader.cancel().catch(() => {});
          return jerr(413, "too_large");
        }
        chunks.push(value);
      }
    }
    const raw = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) {
      raw.set(c, off);
      off += c.byteLength;
    }
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return jerr(400, "bad_request");
    }
    const d = b?.decision;
    if (!b || !str(b.deviceId) || !str(b.msgId) || typeof d !== "object" || d === null || Array.isArray(d))
      return jerr(400, "bad_request");
    if (b.deviceId !== me.id) return jerr(403, "forbidden");
    if (opts.decisionsFile) {
      try {
        mkdirSync(dirname(opts.decisionsFile), { recursive: true });
        // The device's fields can't overwrite who sent it, which message, or when.
        const line = { ...(d as Record<string, unknown>), at: new Date().toISOString(), deviceId: b.deviceId, msgId: b.msgId };
        appendFileSync(opts.decisionsFile, JSON.stringify(line) + "\n");
      } catch (e) {
        log(`[decision] ${b.msgId} FAILED ${e}`);
        return jerr(500, "write_failed");
      }
    }
    return new Response(null, { status: 204 });
  };

  const server = Bun.serve<WsData, never>({
    port: opts.port,
    hostname: opts.hostname,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/health") return new Response("ok");
      if (!authed(req, url)) return jerr(401, "unauthorized");
      const me = await bearer(req, url);
      const unauthorized = () => jerr(401, "unauthorized");

      if (url.pathname === "/events") {
        return srv.upgrade(req, { data: { kind: "events", userId: me?.id } })
          ? undefined
          : jerr(400, "upgrade_failed");
      }

      if (url.pathname === "/tx" || url.pathname === "/ctl" || url.pathname.startsWith("/rx/")) {
        if (!me) return unauthorized();
        const deviceId = url.searchParams.get("deviceId") ?? me.id;
        if (deviceId !== me.id) return unauthorized();
        let rxId = "";
        if (url.pathname.startsWith("/rx/")) {
          try {
            rxId = decodeURIComponent(url.pathname.slice(4));
          } catch {
            return jerr(404, "not_found");
          }
        }
        const data: WsData =
          url.pathname === "/tx"
            ? { kind: "tx", deviceId }
            : url.pathname === "/ctl"
              ? { kind: "ctl", deviceId }
              : { kind: "rx", deviceId, msgId: rxId };
        return srv.upgrade(req, { data }) ? undefined : jerr(400, "upgrade_failed");
      }

      if (req.method === "GET" && url.pathname === "/live") {
        if (!me) return unauthorized();
        const other = url.searchParams.get("with");
        if (!other) return jerr(400, "bad_request");
        if (!(await users.areFriends(me.id, other))) return jerr(403, "not_friends");
        const before = Number(url.searchParams.get("before") ?? "");
        const limit = Number(url.searchParams.get("limit") ?? "");
        return Response.json(await liveLog.page(me.id, other, Number.isFinite(before) && before > 0 ? before : undefined, limit || 20));
      }

      const apiRes = await api(req, url, me);
      if (apiRes) return apiRes;

      if (req.method === "GET" && url.pathname === "/metrics/recent")
        return Response.json(metrics.recent(Number(url.searchParams.get("n") ?? 20) || 20));
      if (req.method !== "POST") return jerr(404, "not_found");
      if (url.pathname === "/metrics/decision") return decision(req, me);
      const b = await body(req);
      switch (url.pathname) {
        case "/register":
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.token) || (b.platform !== "android" && b.platform !== "ios"))
            return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          if (b.platform === "ios" && (!/^[a-f0-9]{2,512}$/i.test(b.token) || b.token.length % 2 !== 0 ||
              (b.environment !== "development" && b.environment !== "production"))) return jerr(400, "bad_request");
          await registry.upsert({ deviceId: b.deviceId, platform: b.platform, token: b.token,
            ...(b.platform === "ios" ? { environment: b.environment as "development" | "production" } : {}) });
          log(`[register] ${b.deviceId} (${b.platform})`);
          return new Response(null, { status: 204 });
        case "/unregister":
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.token)) return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          await registry.remove(me.id, b.token);
          return new Response(null, { status: 204 });
        case "/played":
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          queue.onPlayed(b.deviceId, b.msgId);
          if (await messages.markHeard(b.msgId, b.deviceId)) {
            const row = await messages.get(b.msgId);
            if (row) hub.emit(b.deviceId, { type: "heard", msgId: row.id, from: row.from });
          }
          return new Response(null, { status: 204 });
        case "/held": {
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          const msgId = b.msgId;
          const row = await messages.get(msgId);
          // Only the receiver can hold its message; anything else (the sender, unknown ids) is a harmless no-op.
          if (row && row.to !== b.deviceId) return new Response(null, { status: 204 });
          const wasCurrent = queue.onHeld(b.deviceId, msgId);
          // Held after the end-ack fallback already fired: the phone's notification replaces the missed push.
          const grace = graceTimers.get(msgId);
          const pendingMissed = grace !== undefined || missedCandidates.has(msgId);
          if (grace !== undefined) {
            clearTimeout(grace);
            graceTimers.delete(msgId);
          }
          missedCandidates.delete(msgId);
          // A message still queued behind another changes nothing: no event, and its missed push stays possible.
          if (!wasCurrent && !pendingMissed) return new Response(null, { status: 204 });
          if (!row || row.heard || heldIds.has(msgId)) return new Response(null, { status: 204 });
          heldIds.add(msgId);
          if (heldIds.size > HELD_IDS_CAP) heldIds.delete(heldIds.values().next().value!);
          const e: ServerEvent = { type: "held", msgId, from: row.from, to: row.to };
          hub.emit(row.from, e);
          hub.emit(row.to, e);
          return new Response(null, { status: 204 });
        }
        case "/metrics":
          if (!str(b.msgId) || (b.role !== "sender" && b.role !== "receiver") || typeof b.marks !== "object")
            return jerr(400, "bad_request");
          metrics.report(b.msgId, b.role, { rttMs: Number(b.rttMs ?? 0), marks: b.marks as Record<string, number> });
          return new Response(null, { status: 204 });
        default:
          return jerr(404, "not_found");
      }
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        if (d.kind === "events") {
          if (!d.userId) return ws.close(4401);
          d.unsubscribe = hub.subscribe(d.userId, (e) => ws.send(JSON.stringify(e)));
        } else if (d.kind === "ctl") {
          const sink: ControlSink = {
            send: (m) => ws.send(JSON.stringify(m)),
            // Live audio streams over this socket (live talk spec §6.2): binary frames prefixed with a
            // stream number, after the receiver opted in with {type:"here", streams:true}.
            sendBytes: (b) => {
              ws.send(b);
            },
          };
          d.sink = sink;
          // What this relay can do, before the phone tries any of it (see protocol.ts).
          sendJson(ws, { type: "hello", caps: { txRoll: true } });
          const detachRouter = opts.router.attachControl(d.deviceId, { send: (m) => sendJson(ws, m) });
          const detachPresence = presence.attach(d.deviceId, sink);
          d.detach = () => {
            detachRouter();
            detachPresence();
          };
          log(`[ctl] ${d.deviceId} attached`);
        } else if (d.kind === "rx") {
          let translated: LiveVoiceTranslation | undefined;
          let transcript: LiveTranscript | undefined;
          const preference = voicePreferences(d.deviceId);
          const startTranslation = () => {
            if (!preference?.enabled || !opts.voiceTranslator || !opts.streamingTranscriber) return;
            translated = new LiveVoiceTranslation(opts.voiceTranslator, preference.language, (frame) => {
              if (d.closed) return false;
              ws.send(frame);
              return true;
            }, () => { sendJson(ws, { type: "error", code: "translation_failed" }); ws.close(1011); },
              () => !d.closed && !!voicePreferences(d.deviceId)?.enabled && voicePreferences(d.deviceId)?.language === preference.language);
            transcript = opts.streamingTranscriber.open((text) => translated?.text(text));
          };
          store
            .subscribe(
              d.msgId,
              {
                onFrame: (f) => transcript ? transcript.push(decodeFrame(f).payload) : ws.send(f),
                onEnd: (truncated) => {
                  const end = () => { if (!d.closed) { sendJson(ws, { type: "end", truncated }); ws.close(1000); } };
                  if (transcript && translated) {
                    const voice = translated;
                    void transcript.finish().then((text) => voice.finish(text)).then(end, () => { voice.abort(); ws.close(1011); });
                  } else end();
                },
              },
              // Only the sender or recipient may listen. Checked once the message exists (rx may connect first).
              (m) => {
                if (m.from !== d.deviceId && m.to !== d.deviceId) return false;
                if (m.to === d.deviceId) {
                  startTranslation();
                  metrics.server(d.msgId, { rxAccepted: Date.now() });
                  queue.onRxConnected(d.deviceId, d.msgId);
                }
                return true;
              },
            )
            .then((off) => {
              // The socket may have closed while we waited for "start": don't leave a subscriber behind.
              if (d.closed) { transcript?.abort(); translated?.abort(); off(); }
              else d.unsubscribe = () => { transcript?.abort(); translated?.abort(); off(); };
            })
            .catch((e) => {
              if (e instanceof ForbiddenError) {
                sendJson(ws, { type: "error", code: "forbidden", message: "not_yours" });
                ws.close(4403);
                return;
              }
              sendJson(ws, { type: "error", code: "unknown_msg" });
              ws.close(4404);
            });
        }
      },
      async message(ws, raw) {
        const d = ws.data;
        if (d.kind === "events") return;
        if (typeof raw !== "string") {
          if (d.kind !== "tx" || d.ended) return;
          const bytes = new Uint8Array(raw);
          // A start is still in flight (its friendship check and speech context are awaiting): keep the
          // frame raw until the message exists, so the first words are never dropped (the stash is
          // ingested, in order, by the start handler or by endTx). Frames before any start are dropped,
          // as they always were.
          if (d.starting || !d.msgId) {
            if (d.starting && d.stash !== undefined && d.stash.length < STASH_CAP) d.stash.push(bytes);
            return;
          }
          ingestFrame(d, bytes);
          armTxIdle(d);
          return;
        }
        let c;
        try {
          c = parseControl(raw);
        } catch (e) {
          sendJson(ws, { type: "error", code: "bad_request", message: String(e) });
          return;
        }
        if (d.kind === "ctl" && d.sink) {
          const sink = d.sink;
          presence.ping(d.deviceId, sink);
          if (c.type === "here") return presence.set(d.deviceId, sink, c.on, c.streams === true);
          if (c.type === "latch") {
            if (!c.on) return live.latch(d.deviceId, c.with, false);
            const friends = await users.areFriends(d.deviceId, c.with);
            const why = !friends
              ? "not_friends"
              : !presence.isHere(d.deviceId)
                ? "not_here"
                : !presence.isHere(c.with)
                  ? "friend_not_here"
                  : null;
            if (why) return sink.send({ type: "latch", by: d.deviceId, with: c.with, on: false, rejected: why });
            return live.latch(d.deviceId, c.with, true);
          }
        }
        if (c.type === "ping") return sendJson(ws, { type: "pong", t: c.t, serverTime: Date.now() });
        if (d.kind !== "tx") return;
        if (c.type === "start") {
          if (d.msgId && !d.ended) return sendJson(ws, { type: "error", code: "bad_request", message: "already started" });
          // A previous start on this socket is still setting up (its awaits are in flight): refuse.
          if (d.starting) return sendJson(ws, { type: "error", code: "bad_request", message: "already started" });
          // The previous message on this socket ended: roll straight into the next utterance of the same
          // call, no reconnect (live talk plan: one send socket per call). A fresh socket has no state.
          d.msgId = undefined;
          d.ended = false;
          d.live = false;
          d.stretchId = undefined;
          d.stream = undefined;
          d.lastSeq = undefined;
          d.streamNo = undefined;
          d.framesIn = 0;
          d.starting = true;
          // Frames that arrive while the friendship check and the speech context below await (a
          // microtask here; a D1 read in the Workers shell) are stashed raw and ingested once the
          // message exists, so no first word is ever dropped. A refused start drops them.
          d.stash = [];
          try {
            const refuse = (message: string) => {
              sendJson(ws, { type: "error", code: "bad_request", message });
              ws.close(4403);
            };
            if (c.from !== d.deviceId) return refuse("from must equal deviceId");
            if (c.to === c.from) return refuse("not_friends");
            if (!(await users.areFriends(c.from, c.to))) return refuse("not_friends");
            try {
              store.start({
                msgId: c.msgId,
                from: c.from,
                to: c.to,
                senderName: c.senderName ?? c.from,
                codec: c.codec,
                startedAt: Date.now(),
              });
            } catch (e) {
              d.stash = undefined;
              return sendJson(ws, { type: "error", code: "bad_request", message: String(e) });
            }
            d.translated = false;
            d.msgId = c.msgId;
            d.to = c.to;
            armTxIdle(d);
            metrics.server(c.msgId, { relayStart: Date.now() });
            // Both here: live, straight over the receiver's /ctl (live talk spec §6.2). Latched talk is an
            // utterance of the pair's open stretch; without one (the latch was just released) it's a message.
            d.live = presence.isHere(c.from) && presence.isHere(c.to);
            d.stretchId = d.live && c.mode === "live" ? live.stretchBetween(c.from, c.to) : undefined;
            log(`[tx] ${c.msgId} start ${c.from} → ${c.to}${d.live ? (d.stretchId ? " (live, latched)" : " (live)") : ""}`);
            const [ctx, sender] = await Promise.all([
              opts.streamingTranscriber && c.codec === "pcm16/16000"
                ? speechContext(c.from, c.to, d.stretchId !== undefined)
                : Promise.resolve(undefined),
              users.byId(c.from),
            ]);
            // The message ended while the awaits were in flight (a fast press → release): endTx already
            // ingested the stash and finished it. Nothing more to set up here.
            if (d.ended) return;
            d.streamNo = d.live && presence.canStream(c.to) ? streams.next(c.to) : undefined;
            const preference = voicePreferences(c.to);
            if (preference?.enabled && d.live && d.streamNo !== undefined && opts.voiceTranslator && opts.streamingTranscriber) {
              const streamNo = d.streamNo;
              let started = false;
              let closed = false;
              const end = () => {
                if (closed) return;
                closed = true;
                if (started) presence.send(c.to, { type: "streamEnd", stream: streamNo, msgId: c.msgId });
                voiceStreams.delete(c.msgId);
              };
              const session = new LiveVoiceTranslation(opts.voiceTranslator, preference.language, (frame) => {
                if (closed || !presence.canStream(c.to)) return false;
                if (!started) {
                  started = true;
                  presence.send(c.to, { type: "incoming", msgId: c.msgId, from: c.from, senderName: sender?.name ?? c.senderName ?? c.from, serverSentAt: Date.now(), live: true, stream: streamNo });
                }
                return presence.sendBytes(c.to, encodeStreamFrame(streamNo, frame));
              }, () => {
                presence.send(c.to, { type: "error", code: "translation_failed", message: "Couldn't translate this voice" });
                end();
              }, () => !!voicePreferences(c.to)?.enabled && voicePreferences(c.to)?.language === preference.language && presence.canStream(c.to));
              d.translated = true;
              voiceStreams.set(c.msgId, { session, end });
            }
            if (opts.streamingTranscriber && c.codec === "pcm16/16000") d.stream = openStream(c.msgId, c.from, c.to, d.stretchId, ctx!);
            // Whatever arrived during the awaits goes in now, in seq order.
            const stash = d.stash;
            d.stash = undefined;
            for (const b of stash) ingestFrame(d, b);
            if (!d.stretchId) {
              void messages
                .started({ msgId: c.msgId, from: c.from, to: c.to, codec: c.codec, startedAt: Date.now() })
                .catch((e) => log(`[history] ${c.msgId} start row FAILED ${e}`));
              queue.setTransmitting(c.from, true);
              const started: ServerEvent = { type: "message", phase: "started", msgId: c.msgId, from: c.from, to: c.to, at: Date.now() };
              hub.emit(c.from, started);
              hub.emit(c.to, started);
            }
            if (d.live) {
              liveInFlight.set(c.msgId, d);
              // The receiver takes live audio over this same socket (here {streams:true}): no /rx connection
              // per utterance, so the first word isn't delayed by a TLS handshake plus a replay from frame 0.
              // Without it, the receiver replays over /rx, as before.
              const sent = d.translated || presence.send(c.to, {
                type: "incoming",
                msgId: c.msgId,
                from: c.from,
                senderName: sender?.name ?? c.senderName ?? c.from,
                serverSentAt: Date.now(),
                live: true,
                ...(d.streamNo !== undefined ? { stream: d.streamNo } : {}),
              });
              metrics.server(c.msgId, { pushSent: Date.now(), pushVia: "live" });
              if (!sent) fallBackToCold(d);
            } else {
              queue.enqueue(c.to, c.msgId);
            }
          } finally {
            d.starting = false;
          }
        } else if (c.type === "end") {
          endTx(d, false);
        }
      },
      close(ws) {
        const d = ws.data;
        if (d.kind === "tx") endTx(d, true);
        else if (d.kind === "events") d.unsubscribe?.();
        else if (d.kind === "rx") {
          d.closed = true;
          d.unsubscribe?.();
        }
        else if (d.kind === "ctl") {
          d.detach?.();
          log(`[ctl] ${d.deviceId} detached`);
        }
      },
    },
  });

  const sweeper = setInterval(() => {
    store.sweep();
    metrics.sweep(600_000);
  }, 60_000);
  // Startup requeues, in the old order (stretches close before their pending work is judged). startRelay
  // awaits them so the old invariant holds: once it resolves, every pending job is already queued.
  for (const id of await messages.pendingTranscripts()) transcriptions.enqueue(id);
  await liveLog.closeAbandoned();
  for (const id of await liveLog.pendingUtterances()) liveTranscriptions.enqueue(id);
  for (const id of await liveLog.pendingStretches()) maybeFinish(id);
  return {
    port: server.port!,
    store,
    queue,
    users,
    hub,
    messages,
    transcriptions,
    presence,
    live,
    liveLog,
    liveTranscriptions,
    async liveIdle() {
      await liveTranscriptions.idle();
      while (finishing.size) await Promise.all([...finishing]);
    },
    stop() {
      for (const voice of voiceStreams.values()) { voice.session.abort(); voice.end(); }
      live.stop();
      clearInterval(sweeper);
      for (const t of graceTimers.values()) clearTimeout(t);
      graceTimers.clear();
      server.stop(true);
    },
  };
}
