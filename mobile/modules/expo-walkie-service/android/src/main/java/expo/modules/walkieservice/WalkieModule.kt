package expo.modules.walkieservice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.util.UUID

/** JS-facing API (spec §6.4, Android subset). All real work happens in WalkieService. */
class WalkieModule : Module() {
  private val ctx: Context get() = requireNotNull(appContext.reactContext) { "React context not ready" }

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

    OnCreate {
      WalkieLog.init(ctx)
      WalkieBus.listener = { name, body -> sendEvent(name, body) }
    }

    OnDestroy {
      WalkieBus.listener = null
    }

    AsyncFunction("configure") { cfg: Map<String, Any?>, promise: Promise ->
      val c = WalkieConfig(
        relayUrl = cfg["relayUrl"] as? String ?: throw CodedException("E_BAD_CONFIG", "relayUrl required", null),
        deviceId = cfg["deviceId"] as? String ?: throw CodedException("E_BAD_CONFIG", "deviceId required", null),
        secret = cfg["secret"] as? String ?: throw CodedException("E_BAD_CONFIG", "secret required", null),
        displayName = cfg["displayName"] as? String ?: "",
      )
      val prefs = Prefs.of(ctx)
      prefs.config = c
      WalkieLog.i("module", "configured as ${c.deviceId} → ${c.relayUrl}")
      if (prefs.warmMode) WalkieService.start(ctx, Intent(WalkieService.ACTION_WARM).putExtra(WalkieService.EXTRA_ON, true))

      if (FirebaseApp.getApps(ctx).isEmpty()) {
        // No google-services.json in this build: cold FCM wakes can't work, warm mode still can.
        sendEvent("onError", mapOf("code" to "E_NO_FIREBASE", "message" to "Firebase not configured; only warm mode will work"))
        promise.resolve(null)
        return@AsyncFunction
      }
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        if (!task.isSuccessful) {
          promise.reject("E_FCM_TOKEN", task.exception?.message ?: "could not get FCM token", task.exception)
          return@addOnCompleteListener
        }
        val token = task.result
        sendEvent("onPushToken", mapOf("token" to token, "platform" to "android"))
        RelayClient(c).post(
          "/register",
          JSONObject().put("deviceId", c.deviceId).put("platform", "android").put("token", token),
        ) { ok ->
          if (ok) promise.resolve(null) else promise.reject("E_REGISTER", "relay /register failed (see log)", null)
        }
      }
    }

    AsyncFunction("getConfig") {
      val p = Prefs.of(ctx)
      val c = p.config ?: return@AsyncFunction null
      mapOf(
        "relayUrl" to c.relayUrl,
        "deviceId" to c.deviceId,
        "secret" to c.secret,
        "displayName" to c.displayName,
        "warmMode" to p.warmMode,
      )
    }

    AsyncFunction("startTransmitting") { to: String ->
      val pressAt = SystemClock.elapsedRealtime()
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        throw CodedException("E_NO_MIC_PERMISSION", "RECORD_AUDIO not granted", null)
      }
      if (Prefs.of(ctx).config == null) throw CodedException("E_NOT_CONFIGURED", "call configure() first", null)
      val msgId = UUID.randomUUID().toString()
      WalkieService.start(
        ctx,
        Intent(WalkieService.ACTION_TX)
          .putExtra(WalkieService.EXTRA_TO, to)
          .putExtra(WalkieService.EXTRA_MSG_ID, msgId)
          .putExtra(WalkieService.EXTRA_AT, pressAt),
      )
      mapOf("msgId" to msgId)
    }

    AsyncFunction("stopTransmitting") {
      WalkieService.start(ctx, Intent(WalkieService.ACTION_TX_STOP), foreground = false)
    }

    AsyncFunction("setWarmMode") { on: Boolean ->
      // Without a config there's nothing to connect to; don't leave an idle foreground service up.
      if (on && Prefs.of(ctx).config == null) throw CodedException("E_NOT_CONFIGURED", "register first", null)
      Prefs.of(ctx).warmMode = on
      WalkieService.start(ctx, Intent(WalkieService.ACTION_WARM).putExtra(WalkieService.EXTRA_ON, on), foreground = on)
    }

    AsyncFunction("getBatteryOptimizationStatus") {
      BatteryOptimization.status(ctx)
    }

    AsyncFunction("openBatteryOptimizationSettings") {
      BatteryOptimization.openSettings(ctx)
    }
  }
}
