// The edge router (workers-relay design §5, plan Task 5). Stateless, every PoP: the auth gate and
// JSON errors are byte-identical with the Bun relay, REST rides the shared portable modules over
// the D1/R2 stores, and WebSocket upgrades are forwarded whole — the Durable Object owns the socket.
//
// /played, /held and the metrics sinks are routed below. WebSocket upgrades go to the Durable Objects.
import { createElevenLabs } from "../../src/elevenlabs";
import { D1Translations } from "./stores/d1Translations";
import { createApi, type AssetLoader } from "../../src/api";
import type { ServerEvent } from "../../src/events";
import { constantTimeEqual } from "../../src/hash";
import type { User, UserStore } from "../../src/users";
import { D1LiveLog } from "./stores/d1Live";
import { D1MessageLog } from "./stores/d1Messages";
import { D1Registry } from "./stores/d1Registry";
import { D1UserStore } from "./stores/d1Users";
import type { Env } from "./index";

const jerr = (status: number, error: string) => Response.json({ error }, { status });
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
const te = new TextEncoder();

/** bearer → user, cached per isolate for a minute. Tokens never change; a cache miss is one D1 read. */
const tokenCache = new Map<string, { user: User; expires: number }>();
const TOKEN_TTL_MS = 60_000;
const TOKEN_CACHE_CAP = 500;

function bearerToken(req: Request, url: URL): string {
  const h = req.headers.get("authorization");
  return h?.startsWith("Bearer ") ? h.slice(7).trim() : (url.searchParams.get("token") ?? "");
}

async function bearerUser(users: UserStore, req: Request, url: URL): Promise<User | undefined> {
  const token = bearerToken(req, url);
  if (!token) return undefined;
  const hit = tokenCache.get(token);
  if (hit && hit.expires > Date.now()) return hit.user;
  const user = await users.byToken(token);
  if (!user) return undefined;
  if (tokenCache.size >= TOKEN_CACHE_CAP) tokenCache.delete(tokenCache.keys().next().value!);
  tokenCache.set(token, { user, expires: Date.now() + TOKEN_TTL_MS });
  return user;
}

/** Serves a stored asset from R2 (the Bun shell's twin reads files from disk). */
const serveR2 = (bucket: R2Bucket): AssetLoader => async (key, init) => {
  if (!key) return null;
  const obj = await bucket.get(key);
  if (!obj) return null;
  return new Response(obj.body, {
    headers: { "content-type": init.contentType, ...(init.cacheControl ? { "cache-control": init.cacheControl } : {}) },
  });
};

const body = async (req: Request): Promise<Record<string, unknown>> => {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
};

export async function route(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") return new Response("ok");
  const given = te.encode(req.headers.get("x-ping-secret") ?? url.searchParams.get("secret") ?? "");
  if (!constantTimeEqual(given, te.encode(env.PING_SECRET))) return jerr(401, "unauthorized");

  const users = new D1UserStore(env.DB);
  const me = await bearerUser(users, req, url);
  // Spec §6.7: one record per wake, appended for later review and training — validated here,
  // batched to R2 by the TelemetryDO. A chunked body has no Content-Length, so stream it and stop
  // reading as soon as it passes the cap.
  const DECISION_MAX_BYTES = 16 * 1024;
  const decision = async (req: Request, me: NonNullable<User>): Promise<Response> => {
    if (Number(req.headers.get("content-length") ?? 0) > DECISION_MAX_BYTES) return jerr(413, "too_large");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = req.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > DECISION_MAX_BYTES) {
          void reader.cancel().catch(() => {});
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
      b = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    } catch {
      return jerr(400, "bad_request");
    }
    const d = b?.decision;
    if (!b || !str(b.deviceId) || !str(b.msgId) || typeof d !== "object" || d === null || Array.isArray(d)) {
      return jerr(400, "bad_request");
    }
    if (b.deviceId !== me.id) return jerr(403, "forbidden");
    await telemetry().decision({ deviceId: b.deviceId, msgId: b.msgId, decision: d as Record<string, unknown> });
    return new Response(null, { status: 204 });
  };
  const userStub = (id: string) => env.USER_DO.get(env.USER_DO.idFromName(id));
  const telemetry = () => env.TELEMETRY_DO.get(env.TELEMETRY_DO.idFromName("global"));
  const unauthorized = () => jerr(401, "unauthorized");
  /** Fire-and-forget RPC that must outlive the response: workerd cancels pending work otherwise.
   *  The entry always passes ctx; direct calls (tests) fall back to best-effort. */
  const fire = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p.catch(() => {})) : (p: Promise<unknown>) => void p.catch(() => {});

  /** Events reach the user's Durable Object by RPC (the Bun shell's twin is the in-process EventHub). */
  const rpcHub = {
    emit(userId: string, e: ServerEvent): void {
      fire(userStub(userId).emit(e));
    },
  };

  // WebSockets: the upgrade request is forwarded whole; the DO owns the socket (design §5).
  if (url.pathname === "/tx" || url.pathname === "/ctl" || url.pathname === "/events" || url.pathname.startsWith("/rx/")) {
    if (!me) return unauthorized();
    const deviceId = url.searchParams.get("deviceId") ?? me.id;
    if (deviceId !== me.id) return unauthorized();
    // /tx (the sender's own DO — the pair is only known after "start"), /ctl and /events.
    if (!url.pathname.startsWith("/rx/")) return userStub(me.id).fetch(req);
    // /rx/:msgId — resolve the pair first: ?from= when the app sent it (the wake payload carries the
    // sender id), else one D1 read. The row always exists by the time a push went out (design §8).
    let rxId: string;
    try {
      rxId = decodeURIComponent(url.pathname.slice(4));
    } catch {
      return jerr(404, "not_found");
    }
    const from = url.searchParams.get("from");
    let pair: string;
    if (from) {
      pair = pairKey(me.id, from);
    } else {
      const row = await env.DB.prepare("SELECT from_id, to_id FROM messages WHERE id = ?").bind(rxId).first<{ from_id: string; to_id: string }>();
      if (!row) return jerr(404, "not_found");
      pair = pairKey(row.from_id, row.to_id);
    }
    // Ownership is checked inside the PairDO once the message exists (rx may connect before "start").
    return env.PAIR_DO.get(env.PAIR_DO.idFromName(pair)).fetch(req);
  }

  if (req.method === "GET" && url.pathname === "/live") {
    if (!me) return unauthorized();
    const other = url.searchParams.get("with");
    if (!other) return jerr(400, "bad_request");
    if (!(await users.areFriends(me.id, other))) return jerr(403, "not_friends");
    const before = Number(url.searchParams.get("before") ?? "");
    const limit = Number(url.searchParams.get("limit") ?? "");
    return Response.json(
      await new D1LiveLog(env.DB, env.AUDIO).page(me.id, other, Number.isFinite(before) && before > 0 ? before : undefined, limit || 20),
    );
  }

  const messages = new D1MessageLog(env.DB, env.AUDIO);
  const apiRes = await createApi({
    users, hub: rpcHub, messages, serveAsset: serveR2(env.AUDIO),
    // The phone replaces its friend list from this response on boot and every events reconnect.
    // Without here/latches, everyone looks offline and an open call is cleared.
    presenceOf: async (meId, friend) => {
      const [here, latches] = await Promise.all([
        userStub(friend).isHere().catch(() => false),
        env.PAIR_DO.get(env.PAIR_DO.idFromName(pairKey(meId, friend)))
          .presenceFor(meId, friend)
          .catch(() => ({ theirLatch: false, myLatch: false })),
      ]);
      return { here, theirLatch: latches.theirLatch, myLatch: latches.myLatch };
    },
    translations: env.ELEVENLABS_API_KEY ? new D1Translations(env.DB, createElevenLabs(env.ELEVENLABS_API_KEY)) : undefined,
    loadAudio: async (id) => {
      const key = await messages.audioPath(id);
      if (!key) return undefined;
      const audio = await env.AUDIO.get(key);
      return audio ? new Blob([await audio.arrayBuffer()], { type: "audio/wav" }) : undefined;
    },
  })(req, url, me);
  if (apiRes) {
    // The isolate caches the bearer user for a minute. A profile edit must not keep serving the old one.
    if (req.method === "PATCH" && url.pathname === "/me" && apiRes.ok) {
      const token = bearerToken(req, url);
      if (token) tokenCache.delete(token);
    }
    return apiRes;
  }

  // Telemetry: marks are accepted from anywhere the phones can reach them, batched to R2.
  if (req.method === "GET" && url.pathname === "/metrics/recent") {
    const n = Number(url.searchParams.get("n") ?? 20) || 20;
    return Response.json(await telemetry().recent(n));
  }
  if (req.method !== "POST") return jerr(404, "not_found");
  if (url.pathname === "/metrics/decision") {
    if (!me) return unauthorized();
    return decision(req, me);
  }
  const b = await body(req);
  switch (url.pathname) {
    case "/register":
      if (!me) return unauthorized();
      if (!str(b.deviceId) || !str(b.token) || (b.platform !== "android" && b.platform !== "ios")) return jerr(400, "bad_request");
      if (b.deviceId !== me.id) return jerr(403, "forbidden");
      await new D1Registry(env.DB).upsert({ deviceId: b.deviceId, platform: b.platform, token: b.token });
      // A warm UserDO may have cached "no token" from a wake that raced this register.
      fire(userStub(b.deviceId).forgetRegistry());
      return new Response(null, { status: 204 });
    case "/played":
      if (!me) return unauthorized();
      if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
      if (b.deviceId !== me.id) return jerr(403, "forbidden");
      // The queue's played ack lives in the receiver's Durable Object.
      fire(userStub(b.deviceId).onPlayed(b.deviceId, b.msgId));
      if (await messages.markHeard(b.msgId, b.deviceId)) {
        const row = await messages.get(b.msgId);
        if (row) rpcHub.emit(b.deviceId, { type: "heard", msgId: row.id, from: row.from });
      }
      return new Response(null, { status: 204 });
    case "/held":
      if (!me) return unauthorized();
      if (!str(b.deviceId) || !str(b.msgId)) return jerr(400, "bad_request");
      if (b.deviceId !== me.id) return jerr(403, "forbidden");
      // The full held bookkeeping (ack, grace cancel, held event) is the receiver DO's.
      await userStub(b.deviceId).onHeld(b.deviceId, b.msgId);
      return new Response(null, { status: 204 });
    case "/metrics":
      if (!str(b.msgId) || (b.role !== "sender" && b.role !== "receiver") || typeof b.marks !== "object") return jerr(400, "bad_request");
      fire(
        telemetry().report(b.msgId, b.role, {
          rttMs: Number(b.rttMs ?? 0),
          marks: b.marks as Record<string, number>,
        }),
      );
      return new Response(null, { status: 204 });
    default:
      return jerr(404, "not_found");
  }
}
