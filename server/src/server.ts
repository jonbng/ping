// Relay HTTP + WebSocket server (spec §5.1). All routes require the shared dev secret.
import type { ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { createApi } from "./api";
import { openDb } from "./db";
import { MessageLog } from "./history";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventHub, type ServerEvent } from "./events";
import { UserStore, type User } from "./users";
import { DeliveryQueue } from "./deliveryQueue";
import { ForbiddenError, MessageStore, type StoredMessage } from "./messageStore";
import { MetricsBook } from "./metrics";
import { FRAME_HEADER_BYTES, parseControl, type ServerControl } from "./protocol";
import type { ControlChannel, WakeResult } from "./push/router";
import { Registry } from "./registry";
import { TranscriptionQueue, type Transcriber } from "./transcribe";

export interface Waker {
  wake(receiverId: string, m: StoredMessage): Promise<WakeResult>;
  notifyMissed(receiverId: string, n: { from: string; senderName: string; count: number }): Promise<void>;
  attachControl(deviceId: string, ch: ControlChannel): () => void;
}

export interface RelayOptions {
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
  stop(): void;
}

type WsData =
  | { kind: "tx"; deviceId: string; msgId?: string; ended?: boolean; idle?: ReturnType<typeof setTimeout> }
  | { kind: "rx"; deviceId: string; msgId: string; unsubscribe?: () => void; closed?: boolean }
  | { kind: "ctl"; deviceId: string; detach?: () => void }
  | { kind: "events"; userId?: string; unsubscribe?: () => void };

const jerr = (status: number, error: string) => Response.json({ error }, { status });

const sendJson = (ws: ServerWebSocket<WsData>, m: ServerControl): void => {
  ws.send(JSON.stringify(m));
};

export function startRelay(opts: RelayOptions): Relay {
  const log = opts.log ?? console.log;
  const store = new MessageStore({ waitForStartMs: opts.waitForStartMs });
  const db = openDb(opts.dbPath ?? ":memory:");
  const users = new UserStore(db);
  const hub = new EventHub();
  const messages = new MessageLog(db, opts.audioDir ?? mkdtempSync(join(tmpdir(), "talkie-audio-")));
  const api = createApi({ users, hub, messages });
  const transcriptions = new TranscriptionQueue({
    transcriber: opts.transcriber,
    log,
    load: async (id) => {
      const path = messages.audioPath(id);
      if (!path) return undefined;
      const f = Bun.file(path);
      if (!(await f.exists())) return undefined;
      return { bytes: await f.bytes(), mime: "audio/wav" };
    },
    save: (id, status, text) => {
      messages.setTranscript(id, status, text);
      const row = messages.get(id);
      if (!row) return;
      const e: ServerEvent = { type: "transcript", msgId: id, status, text };
      hub.emit(row.from, e);
      hub.emit(row.to, e);
    },
  });
  const registry = opts.registry ?? new Registry();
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
  const notifyMissed = (msgId: string) => {
    try {
      const row = messages.get(msgId);
      if (!row || row.endedAt === null || row.heard) return;
      messages.markMissed(msgId);
      const senderName = users.byId(row.from)?.name ?? store.get(msgId)?.senderName ?? row.from;
      const count = messages.unheardFrom(row.to, row.from);
      Promise.resolve()
        .then(() => opts.router.notifyMissed(row.to, { from: row.from, senderName, count }))
        .catch((e) => log(`[missed] ${msgId} FAILED ${e}`));
    } catch (e) {
      log(`[missed] ${msgId} FAILED ${e}`);
    }
  };
  const considerMissed = (msgId: string) => {
    const row = messages.get(msgId);
    if (!row) return;
    if (row.endedAt === null) missedCandidates.add(msgId);
    else notifyMissed(msgId);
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
          try {
            considerMissed(msgId);
          } catch (e) {
            log(`[missed] ${msgId} FAILED ${e}`);
          }
        }, missedGraceMs);
        clearTimeout(graceTimers.get(msgId));
        graceTimers.set(msgId, t);
        return;
      }
      considerMissed(msgId);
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

  const endTx = (data: Extract<WsData, { kind: "tx" }>, truncated: boolean) => {
    clearTimeout(data.idle);
    if (!data.msgId || data.ended) return;
    data.ended = true;
    const msgId = data.msgId;
    store.end(msgId, truncated);
    queue.onMessageEnded(msgId);
    queue.setTransmitting(data.deviceId, false);
    const m = store.get(msgId);
    log(`[tx] ${msgId} end${truncated ? " (truncated)" : ""} frames=${m?.frames.length}`);
    if (!m) return;
    // Persisting is async; the delivery queue above must not wait for it.
    messages
      .ended(m)
      .then(({ kept, durationMs }) => {
        if (missedCandidates.delete(msgId) && kept) notifyMissed(msgId);
        const e: ServerEvent = kept
          ? { type: "message", phase: "ended", msgId, from: m.from, to: m.to, at: Date.now(), durationMs }
          : { type: "message", phase: "discarded", msgId, from: m.from, to: m.to, at: Date.now() };
        hub.emit(m.from, e);
        hub.emit(m.to, e);
        if (kept && messages.get(msgId)?.transcriptStatus === "pending") transcriptions.enqueue(msgId);
      })
      .catch((err) => {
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

  const expected = Buffer.from(opts.secret);
  const authed = (req: Request, url: URL) => {
    const given = Buffer.from(req.headers.get("x-talkie-secret") ?? url.searchParams.get("secret") ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const bearer = (req: Request, url: URL): User | undefined => {
    const h = req.headers.get("authorization");
    const t = h?.startsWith("Bearer ") ? h.slice(7).trim() : (url.searchParams.get("token") ?? "");
    return t ? users.byToken(t) : undefined;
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
      const me = bearer(req, url);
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
          registry.upsert({ deviceId: b.deviceId, platform: b.platform, token: b.token });
          log(`[register] ${b.deviceId} (${b.platform})`);
          return new Response(null, { status: 204 });
        case "/played":
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          queue.onPlayed(b.deviceId, b.msgId);
          if (messages.markHeard(b.msgId, b.deviceId)) {
            const row = messages.get(b.msgId);
            if (row) hub.emit(b.deviceId, { type: "heard", msgId: row.id, from: row.from });
          }
          return new Response(null, { status: 204 });
        case "/held": {
          if (!me) return unauthorized();
          if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
          if (b.deviceId !== me.id) return jerr(403, "forbidden");
          const msgId = b.msgId;
          const row = messages.get(msgId);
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
          d.detach = opts.router.attachControl(d.deviceId, { send: (m) => sendJson(ws, m) });
          log(`[ctl] ${d.deviceId} attached (warm)`);
        } else if (d.kind === "rx") {
          store
            .subscribe(
              d.msgId,
              {
                onFrame: (f) => ws.send(f),
                onEnd: (truncated) => {
                  sendJson(ws, { type: "end", truncated });
                  ws.close(1000);
                },
              },
              // Only the sender or recipient may listen. Checked once the message exists (rx may connect first).
              (m) => {
                if (m.from !== d.deviceId && m.to !== d.deviceId) return false;
                if (m.to === d.deviceId) {
                  metrics.server(d.msgId, { rxAccepted: Date.now() });
                  queue.onRxConnected(d.deviceId, d.msgId);
                }
                return true;
              },
            )
            .then((off) => {
              // The socket may have closed while we waited for "start": don't leave a subscriber behind.
              if (d.closed) off();
              else d.unsubscribe = off;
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
      message(ws, raw) {
        const d = ws.data;
        if (d.kind === "events") return;
        if (typeof raw !== "string") {
          if (d.kind !== "tx" || !d.msgId || d.ended) return;
          const bytes = new Uint8Array(raw);
          if (bytes.length >= FRAME_HEADER_BYTES) store.append(d.msgId, bytes);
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
        if (c.type === "ping") return sendJson(ws, { type: "pong", t: c.t, serverTime: Date.now() });
        if (d.kind !== "tx") return;
        if (c.type === "start") {
          if (d.msgId) return sendJson(ws, { type: "error", code: "bad_request", message: "already started" });
          const refuse = (message: string) => {
            sendJson(ws, { type: "error", code: "bad_request", message });
            ws.close(4403);
          };
          if (c.from !== d.deviceId) return refuse("from must equal deviceId");
          if (c.to === c.from || !users.areFriends(c.from, c.to)) return refuse("not_friends");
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
            return sendJson(ws, { type: "error", code: "bad_request", message: String(e) });
          }
          d.msgId = c.msgId;
          armTxIdle(d);
          metrics.server(c.msgId, { relayStart: Date.now() });
          log(`[tx] ${c.msgId} start ${c.from} → ${c.to}`);
          messages.started({ msgId: c.msgId, from: c.from, to: c.to, codec: c.codec, startedAt: Date.now() });
          queue.setTransmitting(c.from, true);
          queue.enqueue(c.to, c.msgId);
          const started: ServerEvent = { type: "message", phase: "started", msgId: c.msgId, from: c.from, to: c.to, at: Date.now() };
          hub.emit(c.from, started);
          hub.emit(c.to, started);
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
  for (const id of messages.pendingTranscripts()) transcriptions.enqueue(id);
  return {
    port: server.port!,
    store,
    queue,
    users,
    hub,
    messages,
    transcriptions,
    stop() {
      clearInterval(sweeper);
      for (const t of graceTimers.values()) clearTimeout(t);
      graceTimers.clear();
      server.stop(true);
    },
  };
}
