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

private fun windowMap(w: Window) = mapOf("start" to w.startMin, "end" to w.endMin)

/** {start, end} minutes from JS (numbers arrive as Double). Range checks are Prefs' (start == end, 0..1439). */
private fun sleepWindowArg(sleep: Map<String, Any?>, name: String): Window {
  val w = sleep[name] as? Map<*, *> ?: throw CodedException("E_BAD_ARG", "$name: {start, end} required", null)
  fun min(key: String): Int {
    val v = (w[key] as? Number)?.toDouble() ?: throw CodedException("E_BAD_ARG", "$name.$key must be a number", null)
    if (v != Math.floor(v) || v < 0 || v > 1439) throw CodedException("E_BAD_ARG", "$name.$key must be a whole minute in 0..1439", null)
    return v.toInt()
  }
  return Window(min("start"), min("end"))
}

/** JS-facing API (spec §6.4, Android subset). All real work happens in WalkieService. */
class WalkieModule : Module() {
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private val ctx: Context get() = requireNotNull(appContext.reactContext) { "React context not ready" }
  private val replayLock = Any()
  private var replayLease: VolumeArbiter.Lease? = null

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
      "onLatch",
    )

    OnCreate {
      WalkieLog.init(ctx)
      WalkieBus.listener = { name, body -> sendEvent(name, body) }
      SpareTx.setConfig(Prefs.of(ctx).config)
      AppVisibility.resumed(appContext.currentActivity)
      SpareTx.setForeground(appContext.currentActivity != null)
      MicPrewarm.setForeground(ctx, appContext.currentActivity != null)
      ControlLink.setForeground(ctx, appContext.currentActivity != null)
      // Play services forgets geofences on reboot/update; the boot receiver covers most cases, app open the rest.
      try {
        HomeSetup.reregister(ctx)
        NightCheck.schedule(ctx)
        SleepLearner.schedule(ctx)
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
      synchronized(replayLock) { replayLease?.release(); replayLease = null }
      AppVisibility.paused()
      SpareTx.setForeground(false)
      MicPrewarm.setForeground(ctx, false)
      ControlLink.setForeground(ctx, false)
      networkCallback?.let { cb ->
        try { ctx.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(cb) } catch (_: Exception) {}
      }
      networkCallback = null
    }

    // A pre-connected send socket only while the app is visible (spec C1: never a socket in the background).
    // Live talk spec §5.1: visible = here (the control socket says so); leaving releases any latch (§5.3).
    OnActivityEntersForeground {
      AppVisibility.resumed(appContext.currentActivity)
      SpareTx.setForeground(true)
      MicPrewarm.setForeground(ctx, true)
      ControlLink.setForeground(ctx, true)
    }
    OnActivityEntersBackground {
      AppVisibility.paused()
      SpareTx.setForeground(false)
      MicPrewarm.setForeground(ctx, false)
      // Leaving ends a call, except the screen turning off during one (it goes on; see LiveLeave).
      LiveLeave.onBackground(ctx)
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
      ControlLink.setConfig(ctx, c)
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

    // live: the friend is here (live talk spec §6.2), so this talk uses call audio and the voice-call mic.
    AsyncFunction("startTransmitting") { to: String, live: Boolean? ->
      val pressAt = SystemClock.elapsedRealtime()
      if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        throw CodedException("E_NO_MIC_PERMISSION", "RECORD_AUDIO not granted", null)
      }
      val cfg = Prefs.of(ctx).config ?: throw CodedException("E_NOT_CONFIGURED", "call configure() first", null)
      val msgId = UUID.randomUUID().toString()
      // Send "start" right now so the relay wakes the receiver while the service and mic are still starting.
      try {
        val marks = Marks(msgId, "sender").apply { markAt("press", pressAt) }
        val socket = TxStart.begin(SpareTx.take(cfg), { RelayClient(cfg).connectTx() }, TxStart.json(cfg, to, msgId), TxStart.listener(msgId, marks))
        EarlyTx.put(msgId, socket, marks)
      } catch (e: Exception) {
        WalkieLog.i("tx", "early start failed (service will send it): ${e.message}")
      }
      try {
        WalkieService.start(
          ctx,
          Intent(WalkieService.ACTION_TX)
            .putExtra(WalkieService.EXTRA_TO, to)
            .putExtra(WalkieService.EXTRA_MSG_ID, msgId)
            .putExtra(WalkieService.EXTRA_AT, pressAt)
            .putExtra(WalkieService.EXTRA_LIVE, live == true),
        )
      } catch (e: Exception) {
        // No service will stream into the early socket: close it now (the relay ends the message) and report.
        EarlyTx.discard(msgId)
        throw e
      }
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

    // Live talk spec §5.3: on = keep the current talk's mic open hands-free (call before the finger lifts);
    // off = hang up (stops the mic). The relay confirms or rejects via onLatch.
    AsyncFunction("setLatched") { to: String, on: Boolean ->
      val action = if (on) WalkieService.ACTION_LATCH else WalkieService.ACTION_TX_STOP
      WalkieService.start(ctx, Intent(action).putExtra(WalkieService.EXTRA_TO, to), foreground = false)
    }

    AsyncFunction("setWarmMode") { on: Boolean ->
      // Without a config there's nothing to connect to; don't leave an idle foreground service up.
      if (on && Prefs.of(ctx).config == null) throw CodedException("E_NOT_CONFIGURED", "register first", null)
      Prefs.of(ctx).warmMode = on
      WalkieService.start(ctx, Intent(WalkieService.ACTION_WARM).putExtra(WalkieService.EXTRA_ON, on), foreground = on)
    }

    AsyncFunction("getLoudness") {
      Prefs.of(ctx).loudness.key
    }

    AsyncFunction("setLoudness") { level: String ->
      val l = Loudness.values().firstOrNull { it.key == level }
        ?: throw CodedException("E_BAD_ARG", "loudness must be quiet, normal, loud or max", null)
      Prefs.of(ctx).loudness = l
    }

    AsyncFunction("getAlwaysLoud") {
      Prefs.of(ctx).alwaysLoud
    }

    AsyncFunction("setAlwaysLoud") { on: Boolean ->
      Prefs.of(ctx).alwaysLoud = on
    }

    AsyncFunction("setMicSource") { source: String ->
      if (source != "voice" && source != "mic") throw CodedException("E_BAD_ARG", "micSource must be voice or mic", null)
      Prefs.of(ctx).micSource = source
      MicPrewarm.refresh()
    }

    // ---------- playback safety (spec §6.6, §6.7) ----------

    AsyncFunction("setSleep") { sleep: Map<String, Any?> ->
      val windows = SleepWindows(sleepWindowArg(sleep, "weeknight"), sleepWindowArg(sleep, "weekend"))
      try {
        Prefs.of(ctx).sleep = windows
        Prefs.of(ctx).sleepManual = true
      } catch (e: IllegalArgumentException) {
        throw CodedException("E_BAD_ARG", e.message ?: "invalid sleep window", e)
      }
    }

    AsyncFunction("getSafety") {
      val p = Prefs.of(ctx)
      val s = p.sleep
      val o = shownOverride(p.override, System.currentTimeMillis())
      mapOf(
        "sleep" to mapOf("weeknight" to windowMap(s.weeknight), "weekend" to windowMap(s.weekend)),
        "bold" to p.bold,
        "hasHome" to (p.home != null),
        "override" to o?.let {
          mapOf(
            "kind" to overrideKind(it),
            "untilMs" to when (it) {
              is Override.LoudOk -> it.untilMs.toDouble()
              is Override.Quiet -> it.untilMs.toDouble()
              Override.QuietUntilHome -> null
            },
          )
        },
        "onboarded" to p.safetyOnboarded,
      )
    }

    AsyncFunction("setBold") { bold: Boolean -> Prefs.of(ctx).bold = bold }

    AsyncFunction("setSafetyOnboarded") { done: Boolean -> Prefs.of(ctx).safetyOnboarded = done }

    // Resolves false without fine location or a good enough fix (nothing is saved then).
    AsyncFunction("markHomeHere") { promise: Promise ->
      try {
        HomeSetup.markHomeHere(ctx) { ok -> promise.resolve(ok) }
      } catch (e: Exception) {
        WalkieLog.i("home", "mark home failed: ${e.message}")
        promise.resolve(false)
      }
    }

    AsyncFunction("setOverride") { kind: String?, minutes: Double? ->
      val now = System.currentTimeMillis()
      fun until(): Long {
        val m = overrideMinutes(minutes) ?: throw CodedException("E_BAD_ARG", "minutes must be a whole number in 1..1440", null)
        return now + m * 60_000L
      }
      val o = when (kind) {
        null -> null
        "loud" -> Override.LoudOk(until())
        "quiet" -> Override.Quiet(until())
        "quietUntilHome" -> {
          if (Prefs.of(ctx).home == null) throw CodedException("E_NO_HOME", "no home saved: quiet until home would never end", null)
          Override.QuietUntilHome
        }
        else -> throw CodedException("E_BAD_ARG", "kind must be loud, quiet, quietUntilHome or null", null)
      }
      Prefs.of(ctx).override = o
      WalkieLog.i("override", "app → ${o?.let(::overrideKind) ?: "auto"}")
      OverrideTile.requestUpdate(ctx)
    }

    // Sound IDs (spec 2026-12-05-sound-ids-design.md §7.3).
    AsyncFunction("setFriendSounds") { map: Map<String, String> ->
      Prefs.of(ctx).setFriendSounds(map)
    }

    // Resolves whether it played. Runs on its own thread: a sound takes up to a second.
    AsyncFunction("playSoundId") { recipeJson: String, opts: Map<String, Any?>?, promise: Promise ->
      val recipe = parseSoundRecipe(recipeJson) ?: return@AsyncFunction promise.resolve(false)
      val friendId = (opts?.get("friendId") as? String)?.ifEmpty { null }
      val moment = opts?.get("moment") as? String ?: "maker"
      val prefs = Prefs.of(ctx)
      if (!shouldPlayMoment(moment, SoundMoments.read(ctx, prefs, friendId))) return@AsyncFunction promise.resolve(false)
      // Recorded before playing, so a second arrival a moment later doesn't sound twice.
      if (moment == "arrive" && friendId != null) prefs.setLastArriveSoundMs(friendId, System.currentTimeMillis())
      playSoundAsync(recipe, friendId, moment, promise)
    }

    AsyncFunction("playSampleSound") { promise: Promise ->
      playSoundAsync(SAMPLE_SOUND, null, "maker", promise)
    }

    AsyncFunction("getRecentDecisions") { n: Int ->
      DecisionLog.recent(ctx, n.coerceIn(0, 500))
    }

    // The app opened this friend: the held messages are seen.
    // Replays from the app (expo-audio) take Ping's volume, like a Loud wake (spec §6.4–§6.5).
    // Synchronous so on/off calls from JS keep their order. On the speaker a low media volume is raised to
    // the floor (quiet loudness leaves it). In-ear the stream is lowered to the cap, because expo-audio's
    // track isn't ours to attenuate. Mute stays mute.
    Function("setReplayVolume") { on: Boolean ->
      synchronized(replayLock) {
        if (on) {
          if (replayLease == null) {
            replayLease = try {
              val route = InputsReader(ctx, Prefs.of(ctx)).currentRoute()
              val inEar = route == Route.WIRED || route == Route.BT_HEADPHONES
              if (inEar) VolumeSession.acquire(ctx, VolumeLevels.HEADPHONES) else VolumeSession.speaker(ctx, Prefs.of(ctx).loudness)
            } catch (e: Exception) {
              WalkieLog.i("volume", "replay acquire failed: ${e.message}")
              null
            }
          }
        } else {
          replayLease?.release()
          replayLease = null
        }
      }
    }

    AsyncFunction("clearHeld") { friendId: String ->
      HeldNotifier.clear(ctx, friendId)
    }

    AsyncFunction("getBatteryOptimizationStatus") {
      BatteryOptimization.status(ctx)
    }

    AsyncFunction("openBatteryOptimizationSettings") {
      BatteryOptimization.openSettings(ctx)
    }
  }

  /** Plays [recipe] off the module queue, wobbling [friendId]'s blob through onLevel events. */
  private fun playSoundAsync(recipe: SoundRecipe, friendId: String?, moment: String, promise: Promise) {
    val ctx = appContext.reactContext?.applicationContext ?: return promise.resolve(false)
    try {
      Thread({
        val played = try {
          Knock.playRecipe(ctx, recipe) { level ->
            WalkieBus.emit("onLevel", mapOf("msgId" to "", "role" to "sound", "friendId" to (friendId ?: ""), "level" to level.toDouble()))
          }
        } catch (e: Exception) {
          WalkieLog.i("sound", "play failed ($moment): ${e.message}")
          false
        }
        promise.resolve(played)
      }, "walkie-sound").start()
    } catch (e: Exception) {
      promise.resolve(false)
    }
  }
}
