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

export type BatteryOptimizationStatus = "exempt" | "optimized" | "unknown";

export type PushTokenEvent = { token: string; platform: "android" };
export type TalkCueEvent = { msgId: string };
export type IncomingTransmissionEvent = { msgId: string; from: string; senderName: string };
export type TransmissionEndedEvent = { msgId: string; truncated: boolean };
export type LatencyMarksEvent = { msgId: string; role: "sender" | "receiver"; marks: Record<string, number> };
export type WalkieErrorEvent = { code: string; message: string };

export type WalkieEvents = {
  onPushToken: (e: PushTokenEvent) => void;
  /** The mic is live (Tmic): the user may start talking. */
  onTalkCue: (e: TalkCueEvent) => void;
  onIncomingTransmission: (e: IncomingTransmissionEvent) => void;
  onTransmissionEnded: (e: TransmissionEndedEvent) => void;
  onLatencyMarks: (e: LatencyMarksEvent) => void;
  onError: (e: WalkieErrorEvent) => void;
};
