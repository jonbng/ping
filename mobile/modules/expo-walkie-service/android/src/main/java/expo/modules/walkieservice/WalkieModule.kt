package expo.modules.walkieservice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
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
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private val ctx: Context get() = requireNotNull(appContext.reactContext) { "React context not ready" }

  override fun definition() = ModuleDefinition {
    Name("ExpoWalkieService")

    Events(
      "onPushToken",
      "onTalkCue",
      "onIncomingTransmission",
      "onTransmissionEnded",
      "onTransmissionHeld",
      "onLatencyMarks",
      "onLevel",
      "onError",
    )

    OnCreate {
      WalkieLog.init(ctx)
      WalkieBus.listener = { name, body -> sendEvent(name, body) }
      SpareTx.setConfig(Prefs.of(ctx).config)
      AppVisibility.resumed(appContext.currentActivity)
      SpareTx.setForeground(appContext.currentActivity != null)
      MicPrewarm.setForeground(ctx, appContext.currentActivity != null)
      // Play services forgets geofences on reboot/update; the boot receiver covers most cases, app open the rest.
      try {
        HomeSetup.reregister(ctx)
        NightCheck.schedule(ctx)
      } catch (e: Exception) {
        WalkieLog.i("module", "home setup failed: ${e.message}")
      }
      val cm = ctx.getSystemService(ConnectivityManager::class.java)
      val cb = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = SpareTx.onNetworkChanged()
        override fun onLost(network: Network) = SpareTx.onNetworkChanged()
      }
      try {
        cm.registerDefaultNetworkCallback(cb)
        networkCallback = cb
      } catch (e: Exception) {
        WalkieLog.i("module", "network callback unavailable: ${e.message}")
      }
    }

    OnDestroy {
      WalkieBus.listener = null
      AppVisibility.paused()
      SpareTx.setForeground(false)
      MicPrewarm.setForeground(ctx, false)
      networkCallback?.let { cb ->
        try { ctx.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(cb) } catch (_: Exception) {}
      }
      networkCallback = null
    }

    // A pre-connected send socket only while the app is visible (spec C1: never a socket in the background).
    OnActivityEntersForeground {
      AppVisibility.resumed(appContext.currentActivity)
      SpareTx.setForeground(true)
      MicPrewarm.setForeground(ctx, true)
    }
    OnActivityEntersBackground {
      AppVisibility.paused()
      SpareTx.setForeground(false)
      MicPrewarm.setForeground(ctx, false)
    }

    AsyncFunction("configure") { cfg: Map<String, Any?>, promise: Promise ->
      val c = WalkieConfig(
        relayUrl = cfg["relayUrl"] as? String ?: throw CodedException("E_BAD_CONFIG", "relayUrl required", null),
        deviceId = cfg["deviceId"] as? String ?: throw CodedException("E_BAD_CONFIG", "deviceId required", null),
        secret = cfg["secret"] as? String ?: throw CodedException("E_BAD_CONFIG", "secret required", null),
        displayName = cfg["displayName"] as? String ?: "",
        token = (cfg["token"] as? String)?.takeIf { it.isNotEmpty() } ?: throw CodedException("E_BAD_CONFIG", "token required", null),
      )
      val prefs = Prefs.of(ctx)
      prefs.config = c
      SpareTx.setConfig(c)
      MicPrewarm.refresh() // the mic permission is usually granted just before configure()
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
        "token" to c.token,
        "warmMode" to p.warmMode,
        "micSource" to p.micSource,
      )
    }

    AsyncFunction("startTransmitting") { to: String ->
      val pressAt = SystemClock.elapsedRealtime()
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        throw CodedException("E_NO_MIC_PERMISSION", "RECORD_AUDIO not granted", null)
      }
      val cfg = Prefs.of(ctx).config ?: throw CodedException("E_NOT_CONFIGURED", "call configure() first", null)
      val msgId = UUID.randomUUID().toString()
      // Send "start" right now so the relay wakes the receiver while the service and mic are still starting.
      try {
        val marks = Marks(msgId, "sender").apply { markAt("press", pressAt) }
        val socket = SpareTx.take(cfg) ?: RelayClient(cfg).connectTx()
        socket.begin(TxStart.json(cfg, to, msgId), TxStart.listener(msgId, marks))
        EarlyTx.put(msgId, socket, marks)
      } catch (e: Exception) {
        WalkieLog.i("tx", "early start failed (service will send it): ${e.message}")
      }
      WalkieService.start(
        ctx,
        Intent(WalkieService.ACTION_TX)
          .putExtra(WalkieService.EXTRA_TO, to)
          .putExtra(WalkieService.EXTRA_MSG_ID, msgId)
          .putExtra(WalkieService.EXTRA_AT, pressAt),
      )
      mapOf("msgId" to msgId)
    }

    // Touch-down: make sure the press path is warm. Records nothing, sends nothing. Runs off the main thread.
    AsyncFunction("prepareTransmitting") {
      if (Prefs.of(ctx).config == null) return@AsyncFunction null
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return@AsyncFunction null
      MicPrewarm.ensure()
      null
      SpareTx.ensure()
    }

    AsyncFunction("cancelPrepare") { }

    AsyncFunction("stopTransmitting") {
      WalkieService.start(ctx, Intent(WalkieService.ACTION_TX_STOP), foreground = false)
    }

    AsyncFunction("setWarmMode") { on: Boolean ->
      // Without a config there's nothing to connect to; don't leave an idle foreground service up.
      if (on && Prefs.of(ctx).config == null) throw CodedException("E_NOT_CONFIGURED", "register first", null)
      Prefs.of(ctx).warmMode = on
      WalkieService.start(ctx, Intent(WalkieService.ACTION_WARM).putExtra(WalkieService.EXTRA_ON, on), foreground = on)
    }

    AsyncFunction("setMicSource") { source: String ->
      if (source != "voice" && source != "mic") throw CodedException("E_BAD_ARG", "micSource must be voice or mic", null)
      Prefs.of(ctx).micSource = source
      MicPrewarm.refresh()
    }

    AsyncFunction("getBatteryOptimizationStatus") {
      BatteryOptimization.status(ctx)
    }

    AsyncFunction("openBatteryOptimizationSettings") {
      BatteryOptimization.openSettings(ctx)
    }
  }
}
