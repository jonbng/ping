import { create } from "zustand";
import type { Friend, Me, MessageRow, ServerEvent } from "../api/client";

export type Mode = "name" | "make" | "field" | "focus" | "me" | "edit" | "add";

export type StoreState = {
  me: Me | null;
  friends: Friend[];
  order: string[];
  threads: Record<string, MessageRow[]>;
  mode: Mode;
  focusedId: string | null;
  setMe: (me: Me | null) => void;
  setMode: (m: Mode) => void;
  focus: (id: string) => void;
  unfocus: () => void;
  bump: (id: string) => void;
  applyEvent: (e: ServerEvent) => void;
  setFriends: (list: Friend[]) => void;
  setThread: (friendId: string, rows: MessageRow[]) => void;
};

function orderFrom(list: Friend[]): string[] {
  return [...list]
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    .map((f) => f.id);
}

function recount(s: StoreState, friendId: string, threads: Record<string, MessageRow[]>): Friend[] {
  const rows = threads[friendId];
  const meId = s.me?.id;
  return s.friends.map((f) => {
    if (f.id !== friendId) return f;
    if (!rows || !meId) return f;
    const n = rows.filter((r) => r.from === friendId && r.to === meId && !r.heard && r.endedAt !== null).length;
    return { ...f, unheard: n };
  });
}

export const useStore = create<StoreState>((set, get) => ({
  me: null,
  friends: [],
  order: [],
  threads: {},
  mode: "field",
  focusedId: null,
  setMe: (me) => set({ me }),
  setMode: (mode) => set({ mode }),
  focus: (id) => set({ focusedId: id, mode: "focus" }),
  unfocus: () => set({ focusedId: null, mode: "field" }),
  bump: (id) => set((s) => ({ order: [id, ...s.order.filter((x) => x !== id)] })),
  setFriends: (list) => set({ friends: list, order: orderFrom(list) }),
  setThread: (friendId, rows) => set((s) => ({ threads: { ...s.threads, [friendId]: rows } })),
  applyEvent: (e) => {
    const s = get();
    const meId = s.me?.id;
    switch (e.type) {
      case "friend": {
        const exists = s.friends.some((f) => f.id === e.friend.id);
        set({
          friends: exists
            ? s.friends.map((f) => (f.id === e.friend.id ? e.friend : f))
            : [...s.friends, e.friend],
          order: exists ? s.order : [e.friend.id, ...s.order],
        });
        return;
      }
      case "profile": {
        const { id, name, color, eyes, shape } = e.user;
        set({
          friends: s.friends.map((f) => (f.id === id ? { ...f, name, color, eyes, shape } : f)),
        });
        return;
      }
      case "message": {
        const other = e.from === meId ? e.to : e.from;
        if (e.phase === "ended") {
          const thread = s.threads[other];
          let threads = s.threads;
          if (thread) {
            const row: MessageRow = {
              id: e.msgId,
              from: e.from,
              to: e.to,
              startedAt: e.at - (e.durationMs ?? 0),
              endedAt: e.at,
              durationMs: e.durationMs ?? null,
              truncated: false,
              transcript: null,
              transcriptStatus: "pending",
              heard: e.from === meId,
              levels: "",
            };
            const i = thread.findIndex((r) => r.id === e.msgId);
            const next =
              i >= 0
                ? thread.map((r, j) => (j === i ? { ...r, endedAt: e.at, durationMs: e.durationMs ?? r.durationMs } : r))
                : [row, ...thread];
            threads = { ...s.threads, [other]: next };
          }
          const friends = s.friends.map((f) =>
            f.id === other
              ? {
                  ...f,
                  lastMessageAt: e.at,
                  unheard: e.from === other && !threads[other] ? f.unheard + 1 : f.unheard,
                }
              : f,
          );
          set({
            threads,
            friends: threads[other] ? recount({ ...s, friends }, other, threads) : friends,
            order: [other, ...s.order.filter((x) => x !== other)],
          });
        } else if (e.phase === "discarded") {
          const thread = s.threads[other];
          if (thread && thread.some((r) => r.id === e.msgId)) {
            set({ threads: { ...s.threads, [other]: thread.filter((r) => r.id !== e.msgId) } });
          }
        }
        return;
      }
      case "transcript": {
        for (const [fid, rows] of Object.entries(s.threads)) {
          if (rows.some((r) => r.id === e.msgId)) {
            set({
              threads: {
                ...s.threads,
                [fid]: rows.map((r) =>
                  r.id === e.msgId
                    ? { ...r, transcriptStatus: e.status, transcript: e.text ?? r.transcript }
                    : r,
                ),
              },
            });
            return;
          }
        }
        return;
      }
      case "heard": {
        for (const [fid, rows] of Object.entries(s.threads)) {
          const row = rows.find((r) => r.id === e.msgId);
          if (!row) continue;
          const threads = { ...s.threads, [fid]: rows.map((r) => (r.id === e.msgId ? { ...r, heard: true } : r)) };
          const sender = row.from;
          set({ threads, friends: recount(s, sender, threads) });
          return;
        }
        return;
      }
    }
  },
}));
