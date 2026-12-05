import { NativeModule, requireNativeModule } from "expo";
import type {
  BatteryOptimizationStatus,
  Loudness,
  MicSource,
  OverrideKind,
  SafetyState,
  SleepWindows,
  SoundMoment,
  WalkieConfig,
  WalkieEvents,
} from "./types";

export * from "./types";

declare class ExpoWalkieServiceModule extends NativeModule<WalkieEvents> {
  /** Persists config natively (used on cold wake without JS), fetches the FCM token and registers with the relay. */
  configure(cfg: WalkieConfig): Promise<void>;
  /** The config saved natively by configure(), plus the warm-mode flag; null if never configured. */
  getConfig(): Promise<(WalkieConfig & { warmMode: boolean; micSource: MicSource }) | null>;
  /**
   * Rejects with code E_NO_MIC_PERMISSION if RECORD_AUDIO is not granted. live: the friend is here (live talk
   * spec §6.2), so the talk uses call audio (echo cancellation) since they may talk back at the same time.
   */
  startTransmitting(to: string, live?: boolean): Promise<{ msgId: string }>;
  /** Ends the current talk, including a latched one (hang up). */
  stopTransmitting(): Promise<void>;
  /**
   * on: keep the current talk to [to] going hands-free after the finger lifts (live talk spec §5.3). off: hang
   * up. The relay confirms with onLatch, or rejects it (then the talk ends as a normal message).
   */
  setLatched(to: string, on: boolean): Promise<void>;
  /** Touch-down: rebuilds the pre-built mic recorder and spare /tx socket if missing. Records nothing; no-op without mic permission or config. */
  prepareTransmitting(): Promise<void>;
  /** No-op, kept so the tap path is symmetric with prepareTransmitting. */
  cancelPrepare(): Promise<void>;
  setWarmMode(on: boolean): Promise<void>;
  setMicSource(source: MicSource): Promise<void>;
  /** The loudness setting for the phone speaker ("loud" by default). */
  getLoudness(): Promise<Loudness>;
  /** Rejects with E_BAD_ARG for an unknown level. */
  setLoudness(level: Loudness): Promise<void>;
  /** Testing aid: every message plays out loud whatever the gate decides (calls and failed reads still hold). */
  getAlwaysLoud(): Promise<boolean>;
  setAlwaysLoud(on: boolean): Promise<void>;
  getBatteryOptimizationStatus(): Promise<BatteryOptimizationStatus>;
  openBatteryOptimizationSettings(): Promise<void>;
  /** Rejects with E_BAD_ARG for minutes outside 0..1439, non-whole minutes or start == end. */
  setSleep(sleep: SleepWindows): Promise<void>;
  getSafety(): Promise<SafetyState>;
  setBold(bold: boolean): Promise<void>;
  setSafetyOnboarded(done: boolean): Promise<void>;
  /** Saves the current place as home. false without fine location or a good enough fix (nothing saved). */
  markHomeHere(): Promise<boolean>;
  /**
   * null clears it (Auto). minutes (a whole number 1..1440, default 60) applies to "loud" and "quiet"; anything
   * else rejects with E_BAD_ARG. "quietUntilHome" rejects with E_NO_HOME when no home is saved.
   */
  setOverride(kind: OverrideKind | null, minutes?: number): Promise<void>;
  /** Replaces the friends' sound ID recipes (JSON by friend id) the phone plays for held and missed messages. */
  setFriendSounds(map: Record<string, string>): Promise<void>;
  /**
   * Plays a sound ID recipe at the Sound ID level; resolves whether it played. While it plays, onLevel events
   * come with role "sound" and the friendId (empty for your own). "maker" is you asking to hear it; the other
   * moments stay quiet when the phone shouldn't make sound (sound IDs spec §5.3).
   */
  playSoundId(recipeJson: string, opts?: { friendId?: string; moment?: SoundMoment }): Promise<boolean>;
  /** Plays the fixed onboarding sample sound ("here's what you'll hear when a message waits"). */
  playSampleSound(): Promise<boolean>;
  /** The last n decision records (JSON strings), newest first. */
  getRecentDecisions(n: number): Promise<string[]>;
  /** The user opened this friend: clears the held notification and its count. */
  clearHeld(friendId: string): Promise<void>;
  /** Synchronous: on takes Ping's volume for an app replay (on the speaker a low volume may be raised to the floor, unless loudness is quiet), off gives it back. */
  setReplayVolume(on: boolean): void;
}

const Walkie = requireNativeModule<ExpoWalkieServiceModule>("ExpoWalkieService");
export default Walkie;

export const configure = (cfg: WalkieConfig) => Walkie.configure(cfg);
export const getConfig = () => Walkie.getConfig();
export const startTransmitting = (to: string, live = false) => Walkie.startTransmitting(to, live);
export const setLatched = (to: string, on: boolean) => Walkie.setLatched(to, on);
export const stopTransmitting = () => Walkie.stopTransmitting();
export const prepareTransmitting = () => Walkie.prepareTransmitting();
export const cancelPrepare = () => Walkie.cancelPrepare();
export const setWarmMode = (on: boolean) => Walkie.setWarmMode(on);
export const setMicSource = (source: MicSource) => Walkie.setMicSource(source);
export const getLoudness = () => Walkie.getLoudness();
export const setLoudness = (level: Loudness) => Walkie.setLoudness(level);
export const getAlwaysLoud = () => Walkie.getAlwaysLoud();
export const setAlwaysLoud = (on: boolean) => Walkie.setAlwaysLoud(on);
export const getBatteryOptimizationStatus = () => Walkie.getBatteryOptimizationStatus();
export const openBatteryOptimizationSettings = () => Walkie.openBatteryOptimizationSettings();
export const setSleep = (sleep: SleepWindows) => Walkie.setSleep(sleep);
export const getSafety = () => Walkie.getSafety();
export const setBold = (bold: boolean) => Walkie.setBold(bold);
export const setSafetyOnboarded = (done: boolean) => Walkie.setSafetyOnboarded(done);
export const markHomeHere = () => Walkie.markHomeHere();
export const setOverride = (kind: OverrideKind | null, minutes?: number) => Walkie.setOverride(kind, minutes);
export const playSampleSound = () => Walkie.playSampleSound();
export const setFriendSounds = (map: Record<string, string>) => Walkie.setFriendSounds(map);
export const playSoundId = (recipeJson: string, opts?: { friendId?: string; moment?: SoundMoment }) =>
  Walkie.playSoundId(recipeJson, opts);
export const getRecentDecisions = (n: number) => Walkie.getRecentDecisions(n);
export const clearHeld = (friendId: string) => Walkie.clearHeld(friendId);
export const setReplayVolume = (on: boolean) => Walkie.setReplayVolume(on);
export function addListener<K extends keyof WalkieEvents>(name: K, fn: WalkieEvents[K]) {
  return Walkie.addListener(name, fn);
}
