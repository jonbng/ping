// The call (live talk, "sit next to them"): a state of the space on top of the store's mode.
// - waiting: you're holding a friend who is here; your blob has dropped down beside them. Slide onto it to stay on.
// - call: you're locked in with them. Everyone else steps away; the transcript runs under you two.
// - invited: they locked in with you while you're in the app. You see the call (they're on, you sit apart, their
//   words stream in); tap yourself to join, tap the background to dismiss.
// Kept out of the main store so the call can be layered over any mode and cleared in one place.
import { create } from "zustand";
import type { MessageRow, Stretch } from "../api/client";

export type CallPhase = "none" | "waiting" | "call" | "invited";

export type CallState = {
  phase: CallPhase;
  /** The friend you're waiting beside or on a call with. */
  with: string | null;
  /** When the call began (ms): held messages from before it aren't part of it. */
  since: number;
  /** Invitations you dismissed, by friend: not shown again until they lock in again. */
  dismissed: Record<string, true>;
  wait(friendId: string): void;
  enter(friendId: string): void;
  invite(friendId: string): void;
  dismiss(): void;
  /** They unlocked: forget the dismissal, so their next lock-in invites you again. */
  forget(friendId: string): void;
  clear(): void;
};

export const useCall = create<CallState>((set) => ({
  phase: "none",
  with: null,
  since: 0,
  dismissed: {},
  wait: (friendId) => set({ phase: "waiting", with: friendId }),
  invite: (friendId) => set({ phase: "invited", with: friendId, since: Date.now() - 2000 }),
  dismiss: () =>
    set((s) => ({ phase: "none", with: null, dismissed: s.with ? { ...s.dismissed, [s.with]: true } : s.dismissed })),
  forget: (friendId) =>
    set((s) => {
      if (!s.dismissed[friendId]) return s;
      const { [friendId]: _gone, ...rest } = s.dismissed;
      return { dismissed: rest };
    }),
  // A couple of seconds back: the held message that became the call started just before.
  enter: (friendId) => set({ phase: "call", with: friendId, since: Date.now() - 2000 }),
  clear: () => set({ phase: "none", with: null }),
}));

export type CallLine = {
  id: string;
  speaker: string;
  text: string;
  at: number;
  /** Still being said: its text grows as it streams in. */
  live: boolean;
};

const said = (t: string | null | undefined) => !!t && t.trim().length > 0;

/**
 * The call's transcript, oldest first: the open stretch's utterances (hands-free talk) plus any held messages
 * between you since the call began (the friend may talk by holding). Lines with nothing said yet are left out.
 */
export function callLines(stretch: Stretch | undefined, rows: readonly MessageRow[], since: number, max = 12): CallLine[] {
  const lines: CallLine[] = [];
  for (const u of stretch?.utterances ?? []) {
    if ((u.status === "pending" || u.status === "done") && said(u.text))
      lines.push({ id: u.id, speaker: u.speaker, text: u.text!.trim(), at: u.startedAt, live: u.status === "pending" });
  }
  const have = new Set(lines.map((l) => l.id));
  for (const r of rows) {
    if (r.startedAt < since || have.has(r.id)) continue;
    if (r.transcriptStatus !== "partial" && r.transcriptStatus !== "done") continue;
    if (!said(r.transcript)) continue;
    lines.push({ id: r.id, speaker: r.from, text: r.transcript!.trim(), at: r.startedAt, live: r.transcriptStatus === "partial" });
  }
  lines.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  return lines.slice(-max);
}

/** The open stretch with this friend, if any (newest first in the store). */
export function openStretch(stretches: readonly Stretch[] | undefined): Stretch | undefined {
  return stretches?.find((s) => s.status === "open");
}
