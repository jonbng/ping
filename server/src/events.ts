// Per-user realtime event fan-out for the /events socket.
import type { Stretch, Utterance } from "./live";
import type { FriendSummary, PublicUser } from "./users";

export type ServerEvent =
  | { type: "message"; phase: "started" | "ended" | "discarded"; msgId: string; from: string; to: string; at: number; durationMs?: number }
  /** "partial": the text so far while it's still being said (streaming transcription). */
  | { type: "transcript"; msgId: string; status: "partial" | "done" | "failed" | "none"; text?: string }
  | { type: "friend"; friend: FriendSummary }
  | { type: "profile"; user: PublicUser }
  | { type: "heard"; msgId: string; from: string }
  /** A photo was stored with a message (photos design §4). */
  | { type: "photo"; msgId: string; from: string; to: string }
  | { type: "held"; msgId: string; from: string; to: string }
  /** A friend opened or left the app (live talk spec §5.1). */
  | { type: "presence"; friendId: string; here: boolean }
  /** Someone in a pair you're part of latched or unlatched (spec §5.3). */
  | { type: "latch"; by: string; with: string; on: boolean }
  /** A live stretch started, ended, or got its transcript and summary (spec §5.4). */
  | { type: "live"; stretch: Stretch }
  /** An utterance of an open stretch: its text so far while it's said ("pending"), then its final state. */
  | { type: "utterance"; stretchId: string; utterance: Utterance };

export class EventHub {
  private subs = new Map<string, Set<(e: ServerEvent) => void>>();

  subscribe(userId: string, send: (e: ServerEvent) => void): () => void {
    let set = this.subs.get(userId);
    if (!set) this.subs.set(userId, (set = new Set()));
    set.add(send);
    return () => {
      set!.delete(send);
      if (set!.size === 0 && this.subs.get(userId) === set) this.subs.delete(userId);
    };
  }

  emit(userId: string, e: ServerEvent): void {
    for (const send of [...(this.subs.get(userId) ?? [])]) {
      try {
        send(e);
      } catch {
        // a dead socket must not stop delivery to the others
      }
    }
  }
}
