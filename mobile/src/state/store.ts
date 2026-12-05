import { create } from "zustand";
import type { Friend, Me, MessageRow, ServerEvent, Stretch } from "../api/client";
import { mergeStretches, upsertStretch, upsertUtterance } from "../talk/live";

/** sound / editSound: make your sound (sound IDs spec §5.1), in onboarding and from You. */
export type Mode = "name" | "make" | "sound" | "safety" | "field" | "focus" | "me" | "edit" | "editSound" | "add" | "scan" | "lens";

export type StoreState = {
  me: Me | null;
  friends: Friend[];
  order: string[];
  threads: Record<string, MessageRow[]>;
  /** Live stretches per friend, newest first (live talk spec §5.4). */
  stretches: Record<string, Stretch[]>;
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
  setStretches: (friendId: string, page: Stretch[]) => void;
  /** A latch change, from /events or the native control socket (both report it; applying twice is fine). */
  applyLatch: (by: string, withId: string, on: boolean) => void;
};

// msgIds already counted (not persisted); reset whenever the server gives a fresh count.
const countedUnheard = new Set<string>();
const countedHeard = new Set<string>();
const CAP = 2000;
function resetCounted() {
  countedUnheard.clear();
  countedHeard.clear();
  earlyTranscript.clear();
}

/** A transcript event that arrived before its bubble (the sender's row is added at the talk cue). */
const earlyTranscript = new Map<string, { status: "partial" | "done" | "failed" | "none"; text?: string }>();

function rememberTranscript(msgId: string, status: "partial" | "done" | "failed" | "none", text?: string) {
  if (earlyTranscript.size >= 32) earlyTranscript.clear();
  earlyTranscript.set(msgId, { status, text });
}

/** Paint a stashed transcript onto a row that didn't exist when the event arrived. */
function withEarly(row: MessageRow): MessageRow {
  const e = earlyTranscript.get(row.id);
  if (!e) return row;
  const final = row.transcriptStatus === "done" || row.transcriptStatus === "failed" || row.transcriptStatus === "none";
  const latePartial = e.status === "partial" && row.transcriptStatus !== "pending" && row.transcriptStatus !== "partial" && row.transcriptStatus !== null;
  if (final || latePartial) {
    earlyTranscript.delete(row.id);
    return row;
  }
  earlyTranscript.delete(row.id);
  return { ...row, transcriptStatus: e.status, transcript: e.text ?? row.transcript };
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
  stretches: {},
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
  setThread: (friendId, rows) => set((s) => ({ threads: { ...s.threads, [friendId]: rows.map(withEarly) } })),
  setStretches: (friendId, page) =>
    set((s) => ({ stretches: { ...s.stretches, [friendId]: mergeStretches(s.stretches[friendId] ?? [], page) } })),
  applyLatch: (by, withId, on) => {
    const meId = get().me?.id;
    if (!meId) return;
    const other = by === meId ? withId : withId === meId ? by : null;
    if (!other) return;
    const field = by === meId ? "myLatch" : "theirLatch";
    set((s) => ({
      friends: s.friends.map((f) =>
        // One latch of mine at a time: latching to someone clears my latch on everyone else.
        f.id === other ? { ...f, [field]: on } : field === "myLatch" && on ? { ...f, myLatch: false } : f,
      ),
    }));
  },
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
        const { id, name, color, eyes, shape, hair, hairColor, sound } = e.user;
        set({
          friends: s.friends.map((f) => (f.id === id ? { ...f, name, color, eyes, shape, hair, hairColor, sound } : f)),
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
          const row = withEarly({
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
          });
          set({ threads: { ...s.threads, [other]: [row, ...(thread ?? [])] } });
        } else if (e.phase === "ended") {
          const thread = s.threads[other];
          let threads = s.threads;
          if (thread) {
            const row = withEarly({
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
            });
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
            earlyTranscript.delete(e.msgId);
            set({
              threads: {
                ...s.threads,
                [fid]: rows.map((r) =>
                  r.id === e.msgId &&
                  // A late streamed piece never replaces the final transcript.
                  !(e.status === "partial" && r.transcriptStatus !== "pending" && r.transcriptStatus !== "partial" && r.transcriptStatus !== null)
                    ? { ...r, transcriptStatus: e.status, transcript: e.text ?? r.transcript }
                    : r,
                ),
              },
            });
            return;
          }
        }
        // The sender's bubble is added at the talk cue, which can land just after the first partial.
        rememberTranscript(e.msgId, e.status, e.text);
        return;
      }
      case "presence": {
        set({
          friends: s.friends.map((f) =>
            // Leaving releases every latch with them (the relay does the same).
            f.id === e.friendId ? { ...f, here: e.here, ...(e.here ? {} : { myLatch: false, theirLatch: false }) } : f,
          ),
        });
        return;
      }
      case "latch":
        get().applyLatch(e.by, e.with, e.on);
        return;
      case "live": {
        const other = e.stretch.a === meId ? e.stretch.b : e.stretch.a;
        set({
          stretches: { ...s.stretches, [other]: upsertStretch(s.stretches[other] ?? [], e.stretch) },
          order: e.stretch.status === "open" ? [other, ...s.order.filter((x) => x !== other)] : s.order,
        });
        return;
      }
      case "utterance": {
        for (const [fid, list] of Object.entries(s.stretches)) {
          if (!list.some((x) => x.id === e.stretchId)) continue;
          set({ stretches: { ...s.stretches, [fid]: list.map((x) => (x.id === e.stretchId ? upsertUtterance(x, e.utterance) : x)) } });
          return;
        }
        return;
      }
      case "held": {
        // The receiver's phone held it (playback safety, spec §6.4): mark the row in whichever thread has it.
        let found = false;
        const threads: Record<string, MessageRow[]> = {};
        for (const [fid, rows] of Object.entries(s.threads)) {
          threads[fid] = rows.some((r) => r.id === e.msgId)
            ? ((found = true), rows.map((r) => (r.id === e.msgId ? { ...r, held: true } : r)))
            : rows;
        }
        if (found) set({ threads });
        return;
      }
      case "photo": {
        // Photos design §4: the row it belongs to now has one (the row may come later, with the page).
        const threads: Record<string, MessageRow[]> = {};
        let found = false;
        for (const [fid, rows] of Object.entries(s.threads)) {
          threads[fid] = rows.some((r) => r.id === e.msgId)
            ? ((found = true), rows.map((r) => (r.id === e.msgId ? { ...r, photo: true } : r)))
            : rows;
        }
        if (found) set({ threads });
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
