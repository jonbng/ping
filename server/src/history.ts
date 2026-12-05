// Persistent message log: what both shells need.
//
// `MessageLog` is the interface both relay shells share (Promise-returning, so D1 fits it); the Bun
// relay's sqlite + WAV-files implementation is BunMessageLog in history.bun.ts, and the Workers
// relay's D1 rows + R2 objects implementation is D1MessageLog. This file is runtime-neutral.
import type { PairScope } from "./live";
import type { StoredMessage } from "./messageStore";

export type TranscriptStatus = "pending" | "done" | "failed" | "none";

export type MessageRow = {
  id: string;
  from: string;
  to: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  truncated: boolean;
  transcript: string | null;
  transcriptStatus: TranscriptStatus | null;
  heard: boolean;
  levels: string; // base64
  /** A photo goes with it (photos design §4). */
  photo: boolean;
};

export interface MessageLog {
  started(m: { msgId: string; from: string; to: string; codec: string; startedAt: number }): Promise<void>;
  ended(m: StoredMessage): Promise<{ kept: boolean; durationMs: number }>;
  get(id: string): Promise<MessageRow | undefined>;
  /** The Bun shell: a file path. The Workers shell: an R2 key. Same column either way. */
  audioPath(id: string): Promise<string | undefined>;
  photoPath(id: string): Promise<string | undefined>;
  attachPhoto(id: string, from: string, to: string, jpeg: Uint8Array): Promise<"forbidden" | { created: boolean; endedAt: number | null }>;
  page(me: string, friend: string, before?: number, limit?: number): Promise<MessageRow[]>;
  markHeard(msgId: string, by: string): Promise<boolean>;
  markMissed(msgId: string): Promise<void>;
  setTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void>;
  pendingTranscripts(scope?: PairScope): Promise<string[]>;
  unheardFrom(receiver: string, sender: string): Promise<number>;
}
