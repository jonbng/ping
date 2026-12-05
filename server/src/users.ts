// Users, bearer tokens and friendships.
//
// `UserStore` is the interface both relay shells share: the Bun relay's synchronous SQLite behind
// Promise-returning signatures (BunUserStore in users.bun.ts), and the Workers relay's D1
// (D1UserStore). This file is runtime-neutral on purpose — the Workers shell imports it without
// dragging any Bun types in (workers-relay design §7, "one codebase, two backends").
import type { Profile } from "./avatar";

export type User = Required<Profile> & { id: string; code: string; createdAt: number };
export type PublicUser = Required<Profile> & { id: string };
export type FriendSummary = PublicUser & { lastMessageAt: number | null; unheard: number };

export class AlreadyFriendsError extends Error {
  constructor() {
    super("already friends");
    this.name = "AlreadyFriendsError";
  }
}

/** Everything both shells need from a user store. Queries are Promise-returning so the D1
 * implementation shares these signatures. */
export interface UserStore {
  create(p: Profile): Promise<{ user: User; token: string }>;
  byToken(token: string): Promise<User | undefined>;
  byId(id: string): Promise<User | undefined>;
  byCode(input: string): Promise<User | undefined>;
  update(id: string, patch: Partial<Profile>): Promise<User>;
  addFriendship(a: string, b: string): Promise<void>;
  areFriends(a: string, b: string): Promise<boolean>;
  friendsOf(id: string): Promise<FriendSummary[]>;
  toPublic(u: User): PublicUser;
}
