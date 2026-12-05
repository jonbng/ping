// Typed JS API of expo-walkie-service (spec §6.4, Android subset).

export type WalkieConfig = {
  /** ws:// or wss:// base URL of the relay, e.g. wss://abc.ngrok.app */
  relayUrl: string;
  deviceId: string;
  secret: string;
  displayName: string;
  /** Per-user auth token issued by the relay. */
  token: string;
};

/** Capture source experiment (spec C2): "voice" = VOICE_COMMUNICATION (echo cancellation), "mic" = plain MIC. */
export type MicSource = "voice" | "mic";

/** How loud messages and the knock play on the phone speaker. "quiet" leaves the media volume alone. The others also lift a low (not muted) media volume up to a floor while they play. */
export type Loudness = "quiet" | "normal" | "loud" | "max";

export type BatteryOptimizationStatus = "exempt" | "optimized" | "unknown";

/** A sleep window in minutes since midnight (0..1439). start > end crosses midnight; start == end is invalid. */
export type SleepWindow = { start: number; end: number };
export type SleepWindows = { weeknight: SleepWindow; weekend: SleepWindow };

export type OverrideKind = "loud" | "quiet" | "quietUntilHome";
/** untilMs (epoch ms) is null for quietUntilHome. */
export type SafetyOverride = { kind: OverrideKind; untilMs: number | null };

export type SafetyState = {
  sleep: SleepWindows;
  bold: boolean;
  hasHome: boolean;
  /** The override in force, or null (Auto). Expired timed overrides read as null. */
  override: SafetyOverride | null;
  onboarded: boolean;
};

/** How a held message was announced: "soundId" = knock, "buzz" = vibration, "silent" = notification only. */
export type HeldLevel = "silent" | "buzz" | "soundId";

export type PushTokenEvent = { token: string; platform: "android" };
export type TalkCueEvent = { msgId: string };
/** live: a friend who is here, talking to you in real time (live talk spec §6.2). */
export type IncomingTransmissionEvent = { msgId: string; from: string; senderName: string; live?: boolean };
export type TransmissionEndedEvent = { msgId: string; truncated: boolean };
export type LatencyMarksEvent = { msgId: string; role: "sender" | "receiver"; marks: Record<string, number> };
/** Live loudness 0..1 (~20/s) while sending or playing; a final level 0 ends each. */
/** role "sound": a sound ID playing (msgId is empty; friendId is whose, empty for your own). */
export type LevelEvent = { msgId: string; role: "sender" | "receiver" | "sound"; level: number; friendId?: string };
/** Why a sound ID plays (sound IDs spec §5.3). */
export type SoundMoment = "maker" | "arrive" | "added" | "tap";
/** The message was not played out loud (spec §6.4); it stays in history. onTransmissionEnded follows once it ends. */
export type TransmissionHeldEvent = { msgId: string; from: string; level: HeldLevel };
export type WalkieErrorEvent = { code: string; message: string };
/**
 * A latch changed in a pair you're in (live talk spec §5.3), as the relay reports it. rejected is set when your
 * own latch was refused ("friend_not_here", "not_here", "not_friends", "offline").
 */
export type LatchEvent = { by: string; with: string; on: boolean; rejected: string | null };

export type WalkieEvents = {
  onPushToken: (e: PushTokenEvent) => void;
  /** The mic is live (Tmic): the user may start talking. */
  onTalkCue: (e: TalkCueEvent) => void;
  onIncomingTransmission: (e: IncomingTransmissionEvent) => void;
  onTransmissionEnded: (e: TransmissionEndedEvent) => void;
  onTransmissionHeld: (e: TransmissionHeldEvent) => void;
  onLatencyMarks: (e: LatencyMarksEvent) => void;
  onLevel: (e: LevelEvent) => void;
  onError: (e: WalkieErrorEvent) => void;
  onLatch: (e: LatchEvent) => void;
};
