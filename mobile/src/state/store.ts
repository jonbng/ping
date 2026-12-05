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

// msgIds already counted (not persisted); reset whenever the server gives a fresh count.
const countedUnheard = new Set<string>();
const countedHeard = new Set<string>();
const CAP = 2000;
function resetCounted() {
  countedUnheard.clear();
  countedHeard.clear();
}

function orderFrom(list: Friend[]): string[] {
  return [...list]
    .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    .map((f) => f.id);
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
  setFriends: (list) => {
    resetCounted();
    set({ friends: list, order: orderFrom(list) });
  },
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
        if (e.phase === "started") {
          // Incoming while their thread is on screen (or loaded): a live "…" bubble that `ended` /
          // `discarded` reconcile by msgId. Mine come from useTalk after the talk cue, not from here.
          if (e.to !== meId) return;
          const thread = s.threads[other];
          const focused = s.mode === "focus" && s.focusedId === other;
          if ((!thread && !focused) || thread?.some((r) => r.id === e.msgId)) return;
          const row: MessageRow = {
            id: e.msgId,
            from: e.from,
            to: e.to,
            startedAt: e.at,
            endedAt: null,
            durationMs: null,
            truncated: false,
            transcript: null,
            transcriptStatus: "pending",
            heard: false,
            levels: "",
          };
          set({ threads: { ...s.threads, [other]: [row, ...(thread ?? [])] } });
        } else if (e.phase === "ended") {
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
          const count = e.to === meId && !countedUnheard.has(e.msgId);
          if (count) {
            if (countedUnheard.size >= CAP) countedUnheard.clear();
            countedUnheard.add(e.msgId);
          }
          const friends = s.friends.map((f) =>
            f.id === other
              ? { ...f, lastMessageAt: e.at, unheard: count ? f.unheard + 1 : f.unheard }
              : f,
          );
          set({
            threads,
            friends,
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
        const row = Object.values(s.threads)
          .flat()
          .find((r) => r.id === e.msgId);
        const already = countedHeard.has(e.msgId) || row?.heard === true;
        if (!already) {
          if (countedHeard.size >= CAP) countedHeard.clear();
          countedHeard.add(e.msgId);
        }
        const threads: Record<string, MessageRow[]> = {};
        for (const [fid, rows] of Object.entries(s.threads)) {
          threads[fid] = rows.some((r) => r.id === e.msgId)
            ? rows.map((r) => (r.id === e.msgId ? { ...r, heard: true } : r))
            : rows;
        }
        set({
          threads,
          friends: already
            ? s.friends
            : s.friends.map((f) =>
                f.id === e.from ? { ...f, unheard: Math.max(0, f.unheard - 1) } : f,
              ),
        });
        return;
      }
    }
  },
}));
