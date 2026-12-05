// JSON routes for identity and friends. Returns null for paths it does not own.
//
// Runtime-neutral: both shells run this file. The event sink is injectable (the Bun shell passes its
// in-process EventHub; the Workers shell passes an RPC shim to the user's Durable Object), and
// stored assets (photos, WAVs) are served through an injected loader (files on the VPS, R2 objects
// in the Workers shell) — same routes, same headers, different substrate.
import { validateProfile, validateProfilePatch } from "./avatar";
import type { ServerEvent } from "./events";
import type { MessageLog } from "./history";
import { MSG_ID_RE } from "./protocol";
import { AlreadyFriendsError, type User, type UserStore } from "./users";

/** What the REST layer needs to push an event to a user. EventHub satisfies this structurally. */
export interface EventSink {
  emit(userId: string, e: ServerEvent): void;
}

/** Voice-message dubbing (the translation feature). Structural, so this file stays runtime-neutral:
 * the Bun shell wires the ElevenLabs-backed Translations class; a Workers wiring would look the same. */
export interface TranslationJobs {
  /** Kick off (or re-attach to) a dubbing job. The audio comes from the shell's own storage. */
  start(id: string, language: string, audio: Blob): Promise<{ status: string }>;
  status(id: string, language: string): Promise<{ status: string; audioUrl?: string }>;
}

/** Serves a stored asset (a photo or a WAV) from wherever the shell keeps them. Null → 404. */
export type AssetLoader = (
  path: string | undefined,
  init: { contentType: string; cacheControl?: string },
) => Promise<Response | null>;

export interface ApiDeps {
  voiceTranslation?: {
    available: boolean;
    set(userId: string, enabled: boolean, language: string): Promise<void>;
  };
  users: UserStore;
  hub: EventSink;
  messages?: MessageLog;
  /** Live talk state for a friend as seen by me (live talk spec §5.1, §5.3). May be async. */
  presenceOf?: (
    me: string,
    friend: string,
  ) => { here: boolean; theirLatch: boolean; myLatch: boolean } | Promise<{ here: boolean; theirLatch: boolean; myLatch: boolean }>;
  serveAsset: AssetLoader;
  /** Dubbing; without it the translation routes 404 (not configured on this shell). */
  translations?: TranslationJobs;
  /** The message's WAV as a Blob, from wherever the shell keeps audio. */
  loadAudio?: (msgId: string) => Promise<Blob | undefined>;
}

/** A phone photo, resized by the app, is well under this. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

const err = (status: number, error: string) => Response.json({ error }, { status });

export function createApi(deps: ApiDeps): (req: Request, url: URL, me: User | undefined) => Promise<Response | null> {
  const { users, hub } = deps;
  const withCode = (u: User) => ({ ...users.toPublic(u), code: u.code });

  /** PUT /messages/:id/photo?to=<friend> (photos design §4): a JPEG for my message to them, or on its own. */
  const putPhoto = async (req: Request, url: URL, me: User, id: string, messages: MessageLog): Promise<Response> => {
    const to = url.searchParams.get("to");
    if (!to || to === me.id) return err(400, "bad_request");
    if (!(await users.areFriends(me.id, to))) return err(403, "not_friends");
    if (!MSG_ID_RE.test(id)) return err(400, "bad_request");
    if (Number(req.headers.get("content-length") ?? 0) > MAX_PHOTO_BYTES) return err(413, "too_large");
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_PHOTO_BYTES) return err(413, "too_large");
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return err(415, "not_jpeg");
    const r = await messages.attachPhoto(id, me.id, to, bytes);
    if (r === "forbidden") return err(403, "forbidden");
    if (r.created) {
      // A photo on its own is a finished message, like one that just ended.
      const ended: ServerEvent = { type: "message", phase: "ended", msgId: id, from: me.id, to, at: r.endedAt ?? Date.now(), durationMs: 0 };
      hub.emit(me.id, ended);
      hub.emit(to, ended);
    }
    const e: ServerEvent = { type: "photo", msgId: id, from: me.id, to };
    hub.emit(me.id, e);
    hub.emit(to, e);
    return new Response(null, { status: 204 });
  };

  return async (req, url, me) => {
    const route = `${req.method} ${url.pathname}`;
    const json = async () => {
      try {
        return await req.json();
      } catch {
        return undefined;
      }
    };

    if (route === "PUT /me/translation") {
      if (!me) return err(401, "unauthorized");
      const p = await json() as { enabled?: unknown; language?: unknown } | undefined;
      if (!p || typeof p.enabled !== "boolean" || !["en", "da", "de", "es", "fr", "sv", "no", "it", "pt", "nl"].includes(p.language as string)) return err(400, "bad_request");
      if (!deps.voiceTranslation?.available) return err(503, "voice_translation_unavailable");
      await deps.voiceTranslation.set(me.id, p.enabled, p.language as string);
      return new Response(null, { status: 204 });
    }

    /**
     * GET/POST /messages/:id/translation?language=<code> (the translation feature): the recipient
     * dubs a message into their own language, explicitly opted in — never by default. A start is
     * billed by the provider, so an opt-out body must never reach it.
     */
    const translationRoute = async (me: User, id: string, messages: MessageLog): Promise<Response> => {
      const row = await messages.get(id);
      if (!row || row.to !== me.id) return err(404, "not_found"); // only the recipient's dubbing
      const language = url.searchParams.get("language");
      if (!language || !["en", "da", "de", "es", "fr", "sv", "no", "it", "pt", "nl"].includes(language)) return err(400, "bad_request");
      const jobs = deps.translations;
      if (!jobs) return err(404, "not_found"); // dubbing not configured on this shell
      if (req.method === "GET") {
        try { return Response.json(await jobs.status(id, language), { headers: { "cache-control": "private, no-store" } }); }
        catch { return err(502, "translation_failed"); }
      }
      const b = (await json()) as { enabled?: unknown } | undefined;
      if (b?.enabled !== true) return err(400, "bad_request"); // explicit opt-in only
      if (row.endedAt === null || !row.durationMs) return err(409, "audio_unavailable");
      const audio = deps.loadAudio ? await deps.loadAudio(id) : undefined;
      if (!audio) return err(404, "not_found");
      if (audio.size > 8 * 1024 * 1024) return err(413, "too_large");
      return Response.json(await jobs.start(id, language, audio));
    };

    if (route === "POST /users") {
      const p = validateProfile(await json());
      if (!p.ok) return err(400, "bad_profile");
      const { user, token } = await users.create(p.value);
      return Response.json({ id: user.id, code: user.code, token, user: users.toPublic(user) }, { status: 201 });
    }

    const msgRoute = url.pathname.match(/^\/messages\/([^/]+)\/(audio|heard|photo|translation)$/);
    const isMsg =
      !!deps.messages &&
      (route === "GET /messages" ||
        (msgRoute !== null &&
          ((msgRoute[2] === "audio" && req.method === "GET") ||
            (msgRoute[2] === "heard" && req.method === "POST") ||
            (msgRoute[2] === "photo" && (req.method === "GET" || req.method === "PUT")) ||
            (msgRoute[2] === "translation" && (req.method === "GET" || req.method === "POST")))));
    if (!isMsg && !["GET /me", "PATCH /me", "POST /friends", "GET /friends"].includes(route)) return null;
    if (!me) return err(401, "unauthorized");

    if (isMsg) {
      const messages = deps.messages!;
      if (route === "GET /messages") {
        const other = url.searchParams.get("with");
        if (!other) return err(400, "bad_request");
        if (!(await users.areFriends(me.id, other))) return err(403, "not_friends");
        const num = (k: string) => {
          const raw = url.searchParams.get(k);
          if (raw === null || raw === "") return undefined;
          const n = Number(raw);
          return Number.isFinite(n) ? n : undefined;
        };
        return Response.json(await messages.page(me.id, other, num("before"), num("limit")));
      }
      let id: string;
      try {
        id = decodeURIComponent(msgRoute![1]);
      } catch {
        return err(404, "not_found");
      }
      if (msgRoute![2] === "photo" && req.method === "PUT") return putPhoto(req, url, me, id, messages);
      if (msgRoute![2] === "translation") return translationRoute(me, id, messages);
      const row = await messages.get(id);
      if (msgRoute![2] === "photo") {
        if (!row || (row.from !== me.id && row.to !== me.id)) return err(404, "not_found");
        const res = await deps.serveAsset(await messages.photoPath(id), {
          contentType: "image/jpeg",
          cacheControl: "private, max-age=31536000, immutable",
        });
        if (!res) return err(404, "not_found");
        return res;
      }
      if (msgRoute![2] === "audio") {
        if (!row || (row.from !== me.id && row.to !== me.id)) return err(404, "not_found");
        const res = await deps.serveAsset(await messages.audioPath(id), { contentType: "audio/wav" });
        if (!res) return err(404, "not_found");
        return res;
      }
      if (!row || row.to !== me.id) return err(404, "not_found");
      if (await messages.markHeard(id, me.id)) hub.emit(me.id, { type: "heard", msgId: id, from: row.from });
      return new Response(null, { status: 204 });
    }

    switch (route) {
      case "GET /me":
        return Response.json(withCode(me));
      case "PATCH /me": {
        const p = validateProfilePatch(await json());
        if (!p.ok) return err(400, "bad_profile");
        const updated = await users.update(me.id, p.value);
        for (const f of await users.friendsOf(me.id)) hub.emit(f.id, { type: "profile", user: users.toPublic(updated) });
        return Response.json(withCode(updated));
      }
      case "GET /friends": {
        const list = await users.friendsOf(me.id);
        const p = deps.presenceOf;
        if (!p) return Response.json(list);
        return Response.json(await Promise.all(list.map(async (f) => ({ ...f, ...(await p(me.id, f.id)) }))));
      }
      default: {
        // POST /friends
        const b = (await json()) as { code?: unknown } | undefined;
        const other = typeof b?.code === "string" ? await users.byCode(b.code) : undefined;
        if (!other) return err(404, "unknown_code");
        if (other.id === me.id) return err(400, "own_code");
        try {
          await users.addFriendship(me.id, other.id);
        } catch (e) {
          if (e instanceof AlreadyFriendsError) return err(409, "already_friends");
          throw e;
        }
        const mine = (await users.friendsOf(me.id)).find((f) => f.id === other.id)!;
        const theirs = (await users.friendsOf(other.id)).find((f) => f.id === me.id)!;
        hub.emit(other.id, { type: "friend", friend: theirs });
        return Response.json(mine, { status: 201 });
      }
    }
  };
}
