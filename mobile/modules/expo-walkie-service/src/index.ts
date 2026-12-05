import { NativeModule, requireNativeModule } from "expo";
import type { BatteryOptimizationStatus, MicSource, WalkieConfig, WalkieEvents } from "./types";

export * from "./types";

declare class ExpoWalkieServiceModule extends NativeModule<WalkieEvents> {
  /** Persists config natively (used on cold wake without JS), fetches the FCM token and registers with the relay. */
  configure(cfg: WalkieConfig): Promise<void>;
  /** The config saved natively by configure(), plus the warm-mode flag; null if never configured. */
  getConfig(): Promise<(WalkieConfig & { warmMode: boolean; micSource: MicSource }) | null>;
  /** Rejects with code E_NO_MIC_PERMISSION if RECORD_AUDIO is not granted. */
  startTransmitting(to: string): Promise<{ msgId: string }>;
  stopTransmitting(): Promise<void>;
  /** Touch-down: rebuilds the pre-built mic recorder and spare /tx socket if missing. Records nothing; no-op without mic permission or config. */
  prepareTransmitting(): Promise<void>;
  /** No-op, kept so the tap path is symmetric with prepareTransmitting. */
  cancelPrepare(): Promise<void>;
  setWarmMode(on: boolean): Promise<void>;
  setMicSource(source: MicSource): Promise<void>;
  getBatteryOptimizationStatus(): Promise<BatteryOptimizationStatus>;
  openBatteryOptimizationSettings(): Promise<void>;
}

const Walkie = requireNativeModule<ExpoWalkieServiceModule>("ExpoWalkieService");
export default Walkie;

export const configure = (cfg: WalkieConfig) => Walkie.configure(cfg);
export const getConfig = () => Walkie.getConfig();
export const startTransmitting = (to: string) => Walkie.startTransmitting(to);
export const stopTransmitting = () => Walkie.stopTransmitting();
export const prepareTransmitting = () => Walkie.prepareTransmitting();
export const cancelPrepare = () => Walkie.cancelPrepare();
export const setWarmMode = (on: boolean) => Walkie.setWarmMode(on);
export const setMicSource = (source: MicSource) => Walkie.setMicSource(source);
export const getBatteryOptimizationStatus = () => Walkie.getBatteryOptimizationStatus();
export const openBatteryOptimizationSettings = () => Walkie.openBatteryOptimizationSettings();
export function addListener<K extends keyof WalkieEvents>(name: K, fn: WalkieEvents[K]) {
  return Walkie.addListener(name, fn);
}
