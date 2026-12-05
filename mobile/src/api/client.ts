import type { EyeId, HaircutId, ShapeId } from "../blob/catalog";
import type { Sound } from "../sound/catalog";

/**
 * sound: the person's sound ID (sound IDs spec §6); the relay always sends it, an old relay didn't.
 * hair/hairColor: likewise optional so a stale relay's profiles still type-check (a missing cut draws no hair).
 */
export type Profile = {
  name: string;
  color: string;
  eyes: EyeId;
  shape: ShapeId;
  hair?: HaircutId;
  hairColor?: string;
  sound?: Sound;
};
export type PublicUser = Profile & { id: string };
export type Me = PublicUser & { code: string };
export type FriendSummary = PublicUser & {
  lastMessageAt: number | null;
  unheard: number;
  /** Live talk (spec §5.1, §5.3): they have the app open; they're latched to me; I'm latched to them. */
  here?: boolean;
  theirLatch?: boolean;
  myLatch?: boolean;
};
export type Friend = FriendSummary;

export type Utterance = {
  id: string;
  speaker: string;
  startedAt: number;
  endedAt: number;
  text: string | null;
  status: "pending" | "done" | "failed" | "none";
};

/** A live stretch (spec §5.4): kept as transcripts only, with a summary when it was long. */
export type Stretch = {
  id: string;
  a: string;
  b: string;
  startedAt: number;
  endedAt: number | null;
  summary: string | null;
  status: "open" | "pending" | "done";
  utterances: Utterance[];
};

export type MessageRow = {
  id: string;
  from: string;
  to: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  truncated: boolean;
  transcript: string | null;
  /** "partial": the text so far, streamed while it's still being said. */
  transcriptStatus: "pending" | "partial" | "done" | "failed" | "none" | null;
  heard: boolean;
  /** The receiver's phone held it (playback safety): set by the `held` event, not by the relay's rows. */
  held?: boolean;
  levels: string; // base64
  /** A photo goes with it (photos design §4); with no audio (durationMs 0) it's a photo on its own. */
  photo?: boolean;
};

export type ServerEvent =
  | {
      type: "message";
      phase: "started" | "ended" | "discarded";
      msgId: string;
      from: string;
      to: string;
      at: number;
      durationMs?: number;
    }
  | { type: "transcript"; msgId: string; status: "partial" | "done" | "failed" | "none"; text?: string }
  | { type: "friend"; friend: FriendSummary }
  | { type: "profile"; user: PublicUser }
  | { type: "heard"; msgId: string; from: string }
  | { type: "photo"; msgId: string; from: string; to: string }
  | { type: "held"; msgId: string; from: string; to: string }
  | { type: "presence"; friendId: string; here: boolean }
  | { type: "latch"; by: string; with: string; on: boolean }
  | { type: "live"; stretch: Stretch }
  /** An utterance of an open stretch: its text so far while it's said ("pending"), then its final state. */
  | { type: "utterance"; stretchId: string; utterance: Utterance };

/**
 * True when the relay couldn't be reached at all (no HTTP status). React Native's fetch rejects with
 * a TypeError ("Network request failed"); expo/fetch, which Expo installs as the global fetch,
 * rejects with a FetchError whose message starts with "fetch failed".
 */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  return e instanceof Error && e.message.startsWith("fetch failed");
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(`api ${status} ${code}`);
    this.name = "ApiError";
  }
}

export type Api = {
  createUser(p: Profile): Promise<{ id: string; code: string; token: string; user: PublicUser }>;
  me(): Promise<Me>;
  updateMe(patch: Partial<Profile>): Promise<Me>;
  addFriend(code: string): Promise<FriendSummary>;
  friends(): Promise<FriendSummary[]>;
  messages(friendId: string, before?: number): Promise<MessageRow[]>;
  markHeard(msgId: string): Promise<void>;
  /** Live stretches with a friend, newest first. */
  live(friendId: string, before?: number): Promise<Stretch[]>;
  setVoiceTranslation(p: { enabled: boolean; language: string }): Promise<void>;
  translation(msgId: string, language: string, start?: boolean): Promise<{ status: string; audioUrl?: string }>;
  audioSource(msgId: string): { uri: string; headers: Record<string, string> };
  photoSource(msgId: string): { uri: string; headers: Record<string, string> };
  /** A local JPEG for my message `msgId` to `to`, or on its own if no such message exists (photos design §4). */
  uploadPhoto(msgId: string, to: string, fileUri: string): Promise<void>;
};

export function createApi(opts: {
  baseUrl: string;
  secret: string;
  getToken: () => string | null | undefined;
}): Api {
  const headers = (auth: boolean, json: boolean): Record<string, string> => {
    const h: Record<string, string> = { "x-ping-secret": opts.secret };
    if (json) h["content-type"] = "application/json";
    const t = opts.getToken();
    if (auth && t) h.authorization = `Bearer ${t}`;
    return h;
  };

  async function req<T>(
    method: string,
    path: string,
    o: { body?: unknown; auth?: boolean } = {},
  ): Promise<T> {
    const res = await fetch(opts.baseUrl + path, {
      method,
      headers: headers(o.auth ?? true, o.body !== undefined),
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    if (!res.ok) {
      let code = "unknown";
      try {
        const j = (await res.json()) as { error?: string };
        if (j && typeof j.error === "string") code = j.error;
      } catch {}
      throw new ApiError(res.status, code);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    createUser: (p) => req("POST", "/users", { body: p, auth: false }),
    me: () => req("GET", "/me"),
    updateMe: (patch) => req("PATCH", "/me", { body: patch }),
    addFriend: (code) => req("POST", "/friends", { body: { code } }),
    friends: () => req("GET", "/friends"),
    messages: (friendId, before) => {
      const q = new URLSearchParams({ with: friendId });
      if (before !== undefined) q.set("before", String(before));
      return req("GET", `/messages?${q.toString()}`);
    },
    markHeard: (msgId) => req("POST", `/messages/${encodeURIComponent(msgId)}/heard`),
    live: (friendId, before) => {
      const q = new URLSearchParams({ with: friendId });
      if (before !== undefined) q.set("before", String(before));
      return req("GET", `/live?${q.toString()}`);
    },
    setVoiceTranslation: (p) => req("PUT", "/me/translation", { body: p }),
    translation: (id, language, start = false) => req(start ? "POST" : "GET", `/messages/${encodeURIComponent(id)}/translation?language=${encodeURIComponent(language)}`, start ? { body: { enabled: true } } : {}),
    audioSource: (msgId) => ({
      uri: `${opts.baseUrl}/messages/${encodeURIComponent(msgId)}/audio`,
      headers: headers(true, false),
    }),
    photoSource: (msgId) => ({
      uri: `${opts.baseUrl}/messages/${encodeURIComponent(msgId)}/photo`,
      headers: headers(true, false),
    }),
    uploadPhoto: async (msgId, to, fileUri) => {
      const body = await (await fetch(fileUri)).blob();
      const q = new URLSearchParams({ to });
      const res = await fetch(`${opts.baseUrl}/messages/${encodeURIComponent(msgId)}/photo?${q.toString()}`, {
        method: "PUT",
        headers: { ...headers(true, false), "content-type": "image/jpeg" },
        body,
      });
      if (!res.ok) throw new ApiError(res.status, "upload_failed");
    },
  };
}
