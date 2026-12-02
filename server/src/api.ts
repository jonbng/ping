// JSON routes for identity and friends. Returns null for paths it does not own.
import { validateProfile, validateProfilePatch } from "./avatar";
import type { EventHub } from "./events";
import type { MessageLog } from "./history";
import { AlreadyFriendsError, type User, type UserStore } from "./users";

export interface ApiDeps {
  users: UserStore;
  hub: EventHub;
  messages?: MessageLog;
  /** Live talk state for a friend as seen by me (live talk spec §5.1, §5.3). */
  presenceOf?: (me: string, friend: string) => { here: boolean; theirLatch: boolean; myLatch: boolean };
}

const err = (status: number, error: string) => Response.json({ error }, { status });

export function createApi(deps: ApiDeps): (req: Request, url: URL, me: User | undefined) => Promise<Response | null> {
  const { users, hub } = deps;
  const withCode = (u: User) => ({ ...users.toPublic(u), code: u.code });

  return async (req, url, me) => {
    const route = `${req.method} ${url.pathname}`;
    const json = async () => {
      try {
        return await req.json();
      } catch {
        return undefined;
      }
    };

    if (route === "POST /users") {
      const p = validateProfile(await json());
      if (!p.ok) return err(400, "bad_profile");
      const { user, token } = users.create(p.value);
      return Response.json({ id: user.id, code: user.code, token, user: users.toPublic(user) }, { status: 201 });
    }

    const msgRoute = url.pathname.match(/^\/messages\/([^/]+)\/(audio|heard)$/);
    const isMsg =
      !!deps.messages &&
      (route === "GET /messages" ||
        (msgRoute !== null && ((msgRoute[2] === "audio" && req.method === "GET") || (msgRoute[2] === "heard" && req.method === "POST"))));
    if (!isMsg && !["GET /me", "PATCH /me", "POST /friends", "GET /friends"].includes(route)) return null;
    if (!me) return err(401, "unauthorized");

    if (isMsg) {
      const messages = deps.messages!;
      if (route === "GET /messages") {
        const other = url.searchParams.get("with");
        if (!other) return err(400, "bad_request");
        if (!users.areFriends(me.id, other)) return err(403, "not_friends");
        const num = (k: string) => {
          const raw = url.searchParams.get(k);
          if (raw === null || raw === "") return undefined;
          const n = Number(raw);
          return Number.isFinite(n) ? n : undefined;
        };
        return Response.json(messages.page(me.id, other, num("before"), num("limit")));
      }
      let id: string;
      try {
        id = decodeURIComponent(msgRoute![1]);
      } catch {
        return err(404, "not_found");
      }
      const row = messages.get(id);
      if (msgRoute![2] === "audio") {
        if (!row || (row.from !== me.id && row.to !== me.id)) return err(404, "not_found");
        const path = messages.audioPath(id);
        if (!path || !(await Bun.file(path).exists())) return err(404, "not_found");
        return new Response(Bun.file(path), { headers: { "content-type": "audio/wav" } });
      }
      if (!row || row.to !== me.id) return err(404, "not_found");
      if (messages.markHeard(id, me.id)) hub.emit(me.id, { type: "heard", msgId: id, from: row.from });
      return new Response(null, { status: 204 });
    }

    switch (route) {
      case "GET /me":
        return Response.json(withCode(me));
      case "PATCH /me": {
        const p = validateProfilePatch(await json());
        if (!p.ok) return err(400, "bad_profile");
        const updated = users.update(me.id, p.value);
        for (const f of users.friendsOf(me.id)) hub.emit(f.id, { type: "profile", user: users.toPublic(updated) });
        return Response.json(withCode(updated));
      }
      case "GET /friends": {
        const list = users.friendsOf(me.id);
        const p = deps.presenceOf;
        return Response.json(p ? list.map((f) => ({ ...f, ...p(me.id, f.id) })) : list);
      }
      default: {
        // POST /friends
        const b = (await json()) as { code?: unknown } | undefined;
        const other = typeof b?.code === "string" ? users.byCode(b.code) : undefined;
        if (!other) return err(404, "unknown_code");
        if (other.id === me.id) return err(400, "own_code");
        try {
          users.addFriendship(me.id, other.id);
        } catch (e) {
          if (e instanceof AlreadyFriendsError) return err(409, "already_friends");
          throw e;
        }
        const mine = users.friendsOf(me.id).find((f) => f.id === other.id)!;
        const theirs = users.friendsOf(other.id).find((f) => f.id === me.id)!;
        hub.emit(other.id, { type: "friend", friend: theirs });
        return Response.json(mine, { status: 201 });
      }
    }
  };
}
