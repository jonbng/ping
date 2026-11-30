package expo.modules.walkieservice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.Closeable

/** Process-local event bus from the service to the JS module. Events are dropped when JS isn't running. */
object WalkieBus {
  @Volatile var listener: ((name: String, body: Map<String, Any?>) -> Unit)? = null
  fun emit(name: String, body: Map<String, Any?>) {
    try { listener?.invoke(name, body) } catch (_: Exception) {}
  }
}

/**
 * Foreground service doing all time-critical work natively (spec §6.3):
 * - RX: started by a high-priority FCM message (or the warm control socket). Type mediaPlayback.
 * - TX: started from the visible app while the user holds the button. Type microphone.
 * - WARM: optional always-on listening with an open control socket. Type mediaPlayback.
 */
class WalkieService : Service() {
  private lateinit var prefs: Prefs
  private var rx: RxSession? = null
  private var tx: TxSession? = null
  private var control: Closeable? = null
  private var controlCfg: WalkieConfig? = null
  private val rxScheduler = RxScheduler<RxRequest>()
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    WalkieLog.init(this)
    prefs = Prefs.of(this)
    ensureChannel(this)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Every start via startForegroundService must call startForeground quickly, even if we then stop.
    updateForeground(pendingRx = intent?.action == ACTION_RX, pendingTx = intent?.action == ACTION_TX)
    val cfg = prefs.config
    if (cfg == null) {
      WalkieLog.i("service", "no config saved; ignoring ${intent?.action}")
      WalkieBus.emit("onError", mapOf("code" to "E_NOT_CONFIGURED", "message" to "configure() was never called"))
      stopIfIdle()
      return START_NOT_STICKY
    }
    when (intent?.action) {
      ACTION_RX -> startRx(
        cfg,
        intent.getStringExtra(EXTRA_MSG_ID) ?: return stopIfIdleSticky(),
        intent.getStringExtra(EXTRA_FROM) ?: "?",
        intent.getStringExtra(EXTRA_SENDER_NAME) ?: "Someone",
        intent.getLongExtra(EXTRA_AT, SystemClock.elapsedRealtime()),
      )
      ACTION_TX -> startTx(
        cfg,
        intent.getStringExtra(EXTRA_TO) ?: return stopIfIdleSticky(),
        intent.getStringExtra(EXTRA_MSG_ID) ?: return stopIfIdleSticky(),
        intent.getLongExtra(EXTRA_AT, SystemClock.elapsedRealtime()),
      )
      ACTION_TX_STOP -> stopTx()
      ACTION_WARM -> setWarm(cfg, intent.getBooleanExtra(EXTRA_ON, false))
      null -> if (prefs.warmMode) setWarm(cfg, true) // restarted by the system (START_STICKY)
    }
    updateForeground()
    stopIfIdle()
    return if (prefs.warmMode) START_STICKY else START_NOT_STICKY
  }

  private fun stopIfIdleSticky(): Int {
    stopIfIdle()
    return START_NOT_STICKY
  }

  // ---------- RX ----------

  private data class RxRequest(val cfg: WalkieConfig, val msgId: String, val from: String, val senderName: String, val wokenAt: Long)

  private inner class RxSession(val cfg: WalkieConfig, val msgId: String, val from: String, val senderName: String, wokenAt: Long) {
    val marks = Marks(msgId, "receiver").apply { markAt("woken", wokenAt) }
    val buffer = JitterBuffer()
    var truncated = false
    var handle: RelayClient.RxHandle? = null
    val phases = PhaseTimes()
    val client = RelayClient(cfg)
    val player = Player(
      buffer,
      onStarted = { marks.mark("audioActive") },
      onFirstAudio = { seq ->
        marks.mark("firstAudioOut")
        marks.set("firstWordSeq0Played", if (seq == 0L) 1 else 0)
      },
      onDrained = { mainHandler.post { finishRx(this) } },
      onError = { msg -> WalkieBus.emit("onError", mapOf("code" to "E_PLAYBACK", "message" to msg)) },
    )
  }

  /** Plays now, queues behind the current message, or drops a duplicate/late wake (see RxScheduler). */
  private fun startRx(cfg: WalkieConfig, msgId: String, from: String, senderName: String, wokenAt: Long) {
    val req = RxRequest(cfg, msgId, from, senderName, wokenAt)
    val now = rxScheduler.offer(msgId, req)
    if (now == null) {
      WalkieLog.i("rx", "wake for $msgId queued or duplicate (active=${rxScheduler.active})")
      return
    }
    beginRx(now)
  }

  private fun beginRx(req: RxRequest) {
    val (cfg, msgId, from, senderName, wokenAt) = req
    val s = RxSession(cfg, msgId, from, senderName, wokenAt)
    rx = s
    acquireWakeLock()
    WalkieLog.i("rx", "incoming $msgId from $from ($senderName)")
    WalkieBus.emit("onIncomingTransmission", mapOf("msgId" to msgId, "from" to from, "senderName" to senderName))
    updateForeground()
    s.marks.mark("rxOpening")
    s.handle = s.client.openRx(msgId, object : RxListener {
      override fun onOpen() = s.marks.mark("rxConnected")
      override fun onFrame(frame: AudioFrame) = s.buffer.push(frame)
      override fun onEnd(truncated: Boolean) {
        s.truncated = truncated
        s.buffer.markEnded()
      }
      override fun onError(code: String, message: String) {
        WalkieLog.i("rx", "$msgId error $code $message")
        WalkieBus.emit("onError", mapOf("code" to code, "message" to message))
        s.truncated = true
        s.buffer.markEnded()
      }
    }, s.phases)
    s.player.start()
  }

  private fun finishRx(s: RxSession) {
    if (rx !== s) return
    s.phases.durations().forEach { (k, v) -> s.marks.set(k, v) }
    s.marks.set("underruns", s.buffer.underruns.toLong())
    s.marks.set("catchUpMs", s.player.catchUpMs)
    val marks = s.marks.toMap()
    WalkieLog.i("rx", "done ${s.msgId} truncated=${s.truncated} skipped=${s.buffer.skippedFrames} marks=$marks")
    s.client.post("/played", JSONObject().put("deviceId", s.cfg.deviceId).put("msgId", s.msgId))
    postMetrics(s.client, s.msgId, "receiver", marks)
    WalkieBus.emit("onTransmissionEnded", mapOf("msgId" to s.msgId, "truncated" to s.truncated))
    WalkieBus.emit("onLatencyMarks", mapOf("msgId" to s.msgId, "role" to "receiver", "marks" to marks))
    teardownRx(s)
    rxScheduler.finish(s.msgId)?.let { beginRx(it) }
    updateForeground()
    stopIfIdle()
  }

  private fun teardownRx(s: RxSession) {
    s.player.stop()
    s.handle?.close()
    if (rx === s) rx = null
    releaseWakeLockIfIdle()
  }

  // ---------- TX ----------

  private inner class TxSession(val cfg: WalkieConfig, val msgId: String, val socket: TxSocket, val marks: Marks) {
    lateinit var capture: Capture
  }

  private fun startTx(cfg: WalkieConfig, to: String, msgId: String, pressAt: Long) {
    tx?.let { stopTx() }
    val marks = Marks(msgId, "sender").apply { markAt("press", pressAt) }
    val start = JSONObject()
      .put("type", "start").put("msgId", msgId).put("from", cfg.deviceId).put("to", to)
      .put("codec", "pcm16/16000").put("clientPressAt", System.currentTimeMillis())
      .put("senderName", cfg.displayName.ifEmpty { cfg.deviceId })
    val socket = RelayClient(cfg).openTx(start, object : TxListener {
      override fun onOpen() = marks.mark("startSent")
      override fun onError(code: String, message: String) {
        WalkieLog.i("tx", "$msgId error $code $message")
        WalkieBus.emit("onError", mapOf("code" to code, "message" to message))
      }
    })
    val s = TxSession(cfg, msgId, socket, marks)
    s.capture = Capture(
      onFrame = { socket.sendFrame(it) },
      onLive = {
        marks.mark("mic")
        haptic()
        WalkieBus.emit("onTalkCue", mapOf("msgId" to msgId))
      },
      onError = { msg ->
        WalkieBus.emit("onError", mapOf("code" to "E_MIC_UNAVAILABLE", "message" to msg))
        mainHandler.post { if (tx === s) stopTx() } // end the message instead of sending an empty one
      },
      onCreated = { marks.mark("micCreated") },
      onStarted = { marks.mark("micStarted") },
    )
    tx = s
    acquireWakeLock()
    updateForeground()
    s.capture.start()
    WalkieLog.i("tx", "start $msgId → $to")
  }

  private fun stopTx() {
    val s = tx ?: return
    tx = null
    s.capture.stop()
    s.socket.end()
    val marks = s.marks.toMap()
    WalkieLog.i("tx", "end ${s.msgId} marks=$marks")
    postMetrics(RelayClient(s.cfg), s.msgId, "sender", marks)
    WalkieBus.emit("onLatencyMarks", mapOf("msgId" to s.msgId, "role" to "sender", "marks" to marks))
    releaseWakeLockIfIdle()
  }

  /**
   * RTT is measured after the message, not on the audio socket: there a ping can queue behind the replayed
   * backlog (inflated) or never be answered when the relay closes right after replaying (0). Both skewed
   * the latency anchoring (server/src/metrics.ts).
   */
  private fun postMetrics(client: RelayClient, msgId: String, role: String, marks: Map<String, Long>) {
    client.measureRtt { rtt ->
      client.post(
        "/metrics",
        JSONObject().put("msgId", msgId).put("role", role).put("rttMs", rtt).put("marks", JSONObject(marks)),
      )
    }
  }

  // ---------- WARM ----------

  private fun setWarm(cfg: WalkieConfig, on: Boolean) {
    prefs.warmMode = on
    // Re-registering (new ngrok URL, new device id) must replace the old control socket, not keep it.
    if (on && (control == null || controlCfg != cfg)) {
      control?.close()
      controlCfg = cfg
      control = RelayClient(cfg).openControl { msg ->
        if (msg.optString("type") == "incoming") {
          val at = SystemClock.elapsedRealtime()
          mainHandler.post {
            val current = prefs.config ?: return@post
            startRx(current, msg.getString("msgId"), msg.optString("from"), msg.optString("senderName", "Someone"), at)
          }
        }
      }
      WalkieLog.i("warm", "on as ${cfg.deviceId} → ${cfg.relayUrl}")
    } else if (!on) {
      control?.close()
      control = null
      controlCfg = null
      WalkieLog.i("warm", "off")
    }
  }

  // ---------- foreground / lifecycle ----------

  private fun updateForeground(pendingRx: Boolean = false, pendingTx: Boolean = false) {
    val listening = rx != null || pendingRx || prefs.warmMode
    val talking = tx != null || pendingTx
    var types = 0
    if (listening || !talking) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    if (talking) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    val text = when {
      tx != null || pendingTx -> "Talking…"
      rx != null -> "${rx!!.senderName} is talking…"
      pendingRx -> "Incoming message…"
      else -> "Listening for friends"
    }
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(text), types)
    } catch (e: Exception) {
      // e.g. ForegroundServiceStartNotAllowedException if started from background without an FCM exemption.
      WalkieLog.i("service", "startForeground failed: ${e.javaClass.simpleName}: ${e.message}")
      WalkieBus.emit("onError", mapOf("code" to "E_FOREGROUND_NOT_ALLOWED", "message" to (e.message ?: e.toString())))
      if (prefs.warmMode && rx == null && tx == null && !pendingRx && !pendingTx) {
        // Typically a START_STICKY restart from the background: a non-foreground service would just be killed,
        // so say warm mode is off instead of pretending it's on. The user re-enables it from the app.
        WalkieLog.i("warm", "cannot stay in the foreground; turning warm mode off")
        prefs.warmMode = false
        control?.close()
        control = null
        controlCfg = null
        WalkieBus.emit("onError", mapOf("code" to "E_WARM_STOPPED", "message" to "Warm mode was turned off: Android refused to keep the service in the foreground"))
      }
    }
  }

  private fun stopIfIdle() {
    if (rx == null && tx == null && !prefs.warmMode) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  override fun onDestroy() {
    rx?.let { teardownRx(it) }
    tx?.let { stopTx() }
    control?.close()
    control = null
    wakeLock?.let { if (it.isHeld) it.release() }
    super.onDestroy()
  }

  private fun buildNotification(text: String): Notification {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val pi = launch?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("Talkie")
      .setContentText(text)
      .setOngoing(true)
      .setSilent(true)
      .setContentIntent(pi)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  private fun acquireWakeLock() {
    val wl = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "talkie:walkie").also { it.setReferenceCounted(false); wakeLock = it }
    wl.acquire(10 * 60 * 1000L) // safety timeout
  }

  private fun releaseWakeLockIfIdle() {
    if (rx == null && tx == null) wakeLock?.let { if (it.isHeld) it.release() }
  }

  private fun haptic() {
    val v = ContextCompat.getSystemService(this, Vibrator::class.java) ?: return
    if (Build.VERSION.SDK_INT >= 29) v.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK))
    else @Suppress("DEPRECATION") v.vibrate(20)
  }

  companion object {
    const val ACTION_RX = "expo.modules.walkieservice.RX"
    const val ACTION_TX = "expo.modules.walkieservice.TX"
    const val ACTION_TX_STOP = "expo.modules.walkieservice.TX_STOP"
    const val ACTION_WARM = "expo.modules.walkieservice.WARM"
    const val EXTRA_MSG_ID = "msgId"
    const val EXTRA_FROM = "from"
    const val EXTRA_SENDER_NAME = "senderName"
    const val EXTRA_TO = "to"
    const val EXTRA_AT = "at"
    const val EXTRA_ON = "on"
    private const val CHANNEL_ID = "walkie"
    private const val NOTIFICATION_ID = 4242
    private val mainHandler by lazy { android.os.Handler(android.os.Looper.getMainLooper()) }

    fun ensureChannel(ctx: Context) {
      val nm = ctx.getSystemService(NotificationManager::class.java)
      if (nm.getNotificationChannel(CHANNEL_ID) == null) {
        nm.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Walkie-talkie", NotificationManager.IMPORTANCE_LOW))
      }
    }

    fun start(ctx: Context, intent: Intent, foreground: Boolean = true) {
      intent.setClass(ctx, WalkieService::class.java)
      if (foreground) ContextCompat.startForegroundService(ctx, intent) else ctx.startService(intent)
    }
  }
}
