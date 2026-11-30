package expo.modules.walkieservice

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** JS-facing API (spec §6.4). Functions are stubs until Task 10 wires the service. */
class WalkieModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ExpoWalkieService")

    Events(
      "onPushToken",
      "onTalkCue",
      "onIncomingTransmission",
      "onTransmissionEnded",
      "onLatencyMarks",
      "onError",
    )

    AsyncFunction("configure") { _: Map<String, Any?> -> notImplemented() }
    AsyncFunction("startTransmitting") { _: String -> notImplemented() }
    AsyncFunction("stopTransmitting") { notImplemented() }
    AsyncFunction("setWarmMode") { _: Boolean -> notImplemented() }
    AsyncFunction("getBatteryOptimizationStatus") { notImplemented() }
    AsyncFunction("openBatteryOptimizationSettings") { notImplemented() }
  }

  private fun notImplemented(): Unit = throw CodedException("E_NOT_IMPLEMENTED", "not implemented yet", null)
}
