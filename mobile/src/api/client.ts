import type { EyeId, ShapeId } from "../blob/catalog";
import type { Sound } from "../sound/catalog";

/** sound: the person's sound ID (sound IDs spec §6); the relay always sends it, an old relay didn't. */
export type Profile = { name: string; color: string; eyes: EyeId; shape: ShapeId; sound?: Sound };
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
  | { type: "held"; msgId: string; from: string; to: string }
  | { type: "presence"; friendId: string; here: boolean }
  | { type: "latch"; by: string; with: string; on: boolean }
  | { type: "live"; stretch: Stretch }
  /** An utterance of an open stretch: its text so far while it's said ("pending"), then its final state. */
  | { type: "utterance"; stretchId: string; utterance: Utterance };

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
  audioSource(msgId: string): { uri: string; headers: Record<string, string> };
};

export function createApi(opts: {
  baseUrl: string;
  secret: string;
  getToken: () => string | null | undefined;
}): Api {
  const headers = (auth: boolean, json: boolean): Record<string, string> => {
    const h: Record<string, string> = { "x-talkie-secret": opts.secret };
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
    audioSource: (msgId) => ({
      uri: `${opts.baseUrl}/messages/${encodeURIComponent(msgId)}/audio`,
      headers: headers(true, false),
    }),
  };
}
