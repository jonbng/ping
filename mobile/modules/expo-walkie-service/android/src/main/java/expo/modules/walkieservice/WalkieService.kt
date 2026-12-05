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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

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
  /** Live streams from friends who are here (live talk spec §6.2): played beside [rx], not queued. */
  private val liveRx = linkedMapOf<String, LiveRxSession>()
  /** Live call audio per friend (live talk over /ctl): one warm track per call, utterance after utterance. */
  private val liveCalls = HashMap<String, CallRx>()
  /** Relay stream number → the call playing it (routing for /ctl frames). */
  private val liveStreams = HashMap<Long, CallRx>()
  /** A call's idle teardown, re-armed as each utterance finishes. */
  private val callTimers = HashMap<String, Runnable>()
  private val rxScheduler = RxScheduler<RxRequest>()
  private var wakeLock: PowerManager.WakeLock? = null
  /** Route re-reads during a LOUD message: binder calls, kept off the main thread, one at a time. */
  private val routeExec: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "walkie-route").apply { isDaemon = true } }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    WalkieLog.init(this)
    prefs = Prefs.of(this)
    instance = this
    ensureChannel(this)
    // Before any playback: a previous process may have died with the volume changed (VolumeSession).
    try { VolumeSession.reconcile(this) } catch (e: Exception) { WalkieLog.i("volume", "reconcile failed: ${e.message}") }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Every start via startForegroundService must call startForeground quickly, even if we then stop.
    updateForeground(pendingRx = intent?.action == ACTION_RX || intent?.action == ACTION_RX_LIVE, pendingTx = intent?.action == ACTION_TX)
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
      ACTION_RX_LIVE -> {
        val stream = intent.getLongExtra(EXTRA_STREAM, -1L)
        if (stream >= 0) {
          // Over /ctl (streams): call audio kept warm across utterances, no /rx socket per sentence.
          startLiveStreamRx(
            cfg,
            stream,
            intent.getStringExtra(EXTRA_MSG_ID) ?: return stopIfIdleSticky(),
            intent.getStringExtra(EXTRA_FROM) ?: "?",
            intent.getStringExtra(EXTRA_SENDER_NAME) ?: "Someone",
            intent.getLongExtra(EXTRA_AT, SystemClock.elapsedRealtime()),
          )
        } else {
          startLiveRx(
            cfg,
            intent.getStringExtra(EXTRA_MSG_ID) ?: return stopIfIdleSticky(),
            intent.getStringExtra(EXTRA_FROM) ?: "?",
            intent.getStringExtra(EXTRA_SENDER_NAME) ?: "Someone",
            intent.getLongExtra(EXTRA_AT, SystemClock.elapsedRealtime()),
          )
        }
      }
      ACTION_TX -> startTx(
        cfg,
        intent.getStringExtra(EXTRA_TO) ?: return stopIfIdleSticky(),
        intent.getStringExtra(EXTRA_MSG_ID) ?: return stopIfIdleSticky(),
        intent.getLongExtra(EXTRA_AT, SystemClock.elapsedRealtime()),
        intent.getBooleanExtra(EXTRA_LIVE, false),
      )
      ACTION_TX_STOP -> stopTx()
      ACTION_LATCH -> latch(intent.getStringExtra(EXTRA_TO) ?: return stopIfIdleSticky())
      ACTION_UNLATCHED -> tx?.let { if (it.latched && it.to == intent.getStringExtra(EXTRA_TO)) stopTx() }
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

  private inner class RxSession(val cfg: WalkieConfig, val pipe: RxPipe, val from: String, val senderName: String) {
    val msgId get() = pipe.msgId
    val marks get() = pipe.marks
    val buffer get() = pipe.buffer
    val truncated get() = pipe.truncated
    val client get() = pipe.client
    /** Ping's hold on the volume while this message plays out loud. Released on every end path. */
    @Volatile var lease: VolumeArbiter.Lease? = null
    /** Set once audio was actually written to the track. */
    @Volatile var firstAudio = false
    /** What the LOUD decision saw; playback stops if the output changes from it (see routeObsStops). */
    @Volatile var decidedObs: RouteObs? = null
    val decidedRoute: Route? get() = decidedObs?.route
    /** The device the track actually plays on, as last reported by the Player (null until routed). */
    @Volatile var routed: android.media.AudioDeviceInfo? = null
    var routeWatch: RouteWatch? = null
    /** A route check is queued on routeExec (coalesces triggers). */
    val routeCheckPending = AtomicBoolean(false)
    var routeTicker: Runnable? = null
    /** Set once the message is held instead of played (decided below LOUD, or switched to held later). */
    var held: Level? = null
    var heldSince = 0L
    /** Overrides the held outcome in the log (e.g. "route-changed"), and why it was held after a LOUD decision. */
    var forcedOutcome: String? = null
    var why: String? = null
    /** /played or /held was posted. */
    var acked = false
    private val meter = LevelMeter { WalkieBus.emit("onLevel", mapOf("msgId" to msgId, "role" to "receiver", "level" to it.toDouble())) }
    val player = Player(
      buffer,
      onStarted = { marks.mark("audioActive") },
      onFirstAudio = { seq ->
        firstAudio = true
        marks.mark("firstAudioOut")
        marks.set("firstWordSeq0Played", if (seq == 0L) 1 else 0)
      },
      onDrained = { mainHandler.post { finishRx(this) } },
      onError = { msg ->
        releaseLease()
        WalkieBus.emit("onError", mapOf("code" to "E_PLAYBACK", "message" to msg))
      },
      onFrameWritten = { meter.push(it, SystemClock.elapsedRealtime()) },
      loudener = prefs.loudness.loudener(),
      onRouted = { dev ->
        routed = dev
        requestRouteCheck(this)
      },
    )

    /** Idempotent: the lease's own release is, and the field is cleared. */
    fun releaseLease() {
      lease?.release()
      lease = null
    }

    fun stopRouteWatch() {
      routeWatch?.stop()
      routeWatch = null
      routeTicker?.let(mainHandler::removeCallbacks)
      routeTicker = null
    }
  }

  /** Plays now, queues behind the current message, or drops a duplicate/late wake (see RxScheduler). */
  private fun startRx(cfg: WalkieConfig, msgId: String, from: String, senderName: String, wokenAt: Long) {
    val req = RxRequest(cfg, msgId, from, senderName, wokenAt)
    val now = rxScheduler.offer(msgId, req)
    if (now == null) {
      WalkieLog.i("rx", "wake for $msgId queued or duplicate (active=${rxScheduler.active})")
      // A duplicate wake may have opened a second early socket: close it. A queued one keeps its socket.
      if (!rxScheduler.isQueued(msgId)) EarlyRx.discard(msgId)
      return
    }
    beginRx(now)
  }

  private fun beginRx(req: RxRequest) {
    val (cfg, msgId, from, senderName, wokenAt) = req
    // Normally the FCM handler already started connecting (EarlyRx); warm-mode wakes connect here.
    val early = EarlyRx.take(msgId)
    val pipe = early ?: RxPipe(RelayClient(cfg), msgId, Marks(msgId, "receiver").apply { markAt("woken", wokenAt) })
    val s = RxSession(cfg, pipe, from, senderName)
    rx = s
    acquireWakeLock()
    WalkieLog.i("rx", "incoming $msgId from $from ($senderName)")
    WalkieBus.emit("onIncomingTransmission", mapOf("msgId" to msgId, "from" to from, "senderName" to senderName))
    updateForeground()
    if (early == null) pipe.open()
    // Live talk spec §5.5: during a live stretch, someone else's message never plays over the conversation.
    val partner = LiveLatch.state.partner()
    if (partner != null && partner != from) {
      WalkieLog.i("rx", "$msgId from $from held: live with $partner")
      switchToHeld(s, Level.SILENT, forcedOutcome = "live", why = "live", knock = false)
      return
    }
    // The socket keeps opening (and buffering) while the gate decides; the player waits for the decision.
    decideThenPlay(s)
  }

  /**
   * Off the main thread (InputsReader blocks for up to ~150 ms): reads the inputs, decides the level and, for
   * LOUD, takes the volume lease. Then back on the main thread it plays or holds. Anything that throws is
   * SILENT (held), never LOUD: decideSafely covers reading and deciding, the finally block everything else.
   */
  private fun decideThenPlay(s: RxSession) {
    val app = applicationContext
    val work = Runnable {
      var lease: VolumeArbiter.Lease? = null
      var handedOff = false
      try {
        val t0 = SystemClock.elapsedRealtime()
        var detail: ReadDetail? = null
        val (inputs, gated) = decideSafely { InputsReader(app, prefs).readDetailed().also { detail = it.detail }.inputs }
        val first = debugAlwaysLoud(gated, inputs, prefs.alwaysLoud)
        val readMs = SystemClock.elapsedRealtime() - t0
        if (inputs != null && inputs.atHome == true) clearQuietUntilHome(app, "home at wake")
        val d = if (first.level != Level.LOUD) first else {
          val inEar = inputs?.route == Route.WIRED || inputs?.route == Route.BT_HEADPHONES
          // Speaker: the loudener, and a low media volume is raised to the floor. In-ear, a track gain caps it.
          // Mute stays mute.
          val l = try {
            if (inEar) VolumeSession.inEar(app, inputs?.route).let { (lease, gain) -> s.player.trackGain = gain; lease }
            else VolumeSession.speaker(app, prefs.loudness)
          } catch (e: Exception) {
            WalkieLog.i("volume", "acquire failed: ${e.message}")
            null
          }
          if (l?.ok == true) lease = l else l?.release()
          afterVolume(first, leaseOk = l?.ok == true)
        }
        val reason = heldReason(d, inputsOk = inputs != null)
        WalkieLog.i("gate", "${s.msgId}: ${d.level} rule=${d.rule} caps=${d.caps} read=${readMs}ms" + (reason?.let { " held=$it" } ?: ""))
        DecisionLog.record(app, s.client, s.cfg.deviceId, decisionJson(s.msgId, inputs, d, readMs, reason, detail))
        val l = lease
        val obs = if (inputs != null) observeRoute(detail?.outputs ?: emptyList()) else null
        handedOff = mainHandler.post { onDecided(s, d, l, obs) }
      } catch (t: Throwable) {
        WalkieLog.i("gate", "gate failed: ${t.javaClass.simpleName}: ${t.message}")
      } finally {
        if (!handedOff) {
          lease?.release()
          val err = Decision(Level.SILENT, "error:gate", emptyList())
          try { DecisionLog.record(app, s.client, s.cfg.deviceId, decisionJson(s.msgId, null, err, 0, "error")) } catch (_: Throwable) {}
          mainHandler.post { onDecided(s, err, null, null) }
        }
      }
    }
    try {
      Thread(work, "walkie-gate").apply { priority = Thread.MAX_PRIORITY }.start()
    } catch (e: Exception) {
      WalkieLog.i("gate", "gate thread failed: ${e.message}")
      onDecided(s, Decision(Level.SILENT, "error:thread", emptyList()), null, null)
    }
  }

  /** "Quiet until I'm home" is over: the phone is home. Compare-and-set: only if it's still that override. */
  private fun clearQuietUntilHome(ctx: Context, why: String) {
    if (!prefs.clearOverrideIf { clearsQuietUntilHome(it, atHome = true) }) return
    WalkieLog.i("override", "quiet until home cleared ($why)")
    OverrideTile.requestUpdate(ctx)
  }

  private fun onDecided(s: RxSession, d: Decision, lease: VolumeArbiter.Lease?, obs: RouteObs?) {
    if (rx !== s) { // torn down while deciding (e.g. the service is being destroyed)
      lease?.release()
      return
    }
    if (d.level == Level.LOUD && lease != null && obs != null) {
      s.lease = lease
      s.decidedObs = obs
      // Extra triggers besides the track's own routing reports: device changes, becoming noisy, and a
      // periodic recheck for the whole message. The first check runs once the track has started (onRouted).
      s.routeWatch = RouteWatch(this, mainHandler) { noisy -> onRouteEvent(s, noisy) }.also { it.start() }
      val ticker = object : Runnable {
        override fun run() {
          if (rx !== s || s.held != null || s.routeTicker !== this) return
          requestRouteCheck(s)
          mainHandler.postDelayed(this, ROUTE_TICK_MS)
        }
      }
      s.routeTicker = ticker
      mainHandler.postDelayed(ticker, ROUTE_TICK_MS)
      s.player.start()
    } else {
      lease?.release()
      holdRx(s, if (d.level == Level.LOUD) Level.BUZZ else d.level)
    }
  }

  /** A device change or "becoming noisy" during a LOUD message. Noisy (headphones → speaker) stops at once
   *  unless the message was already on the speaker; anything else re-reads the route. */
  private fun onRouteEvent(s: RxSession, noisy: Boolean) {
    val decided = s.decidedRoute ?: return
    if (noisy && noisyStops(decided)) stopForRoute(s, "noisy") else requestRouteCheck(s)
  }

  /**
   * Queues one route check on routeExec (coalesced: triggers while one is queued are merged). It compares the
   * track's routed device, or the media route read when the track hasn't reported one, against the decision.
   * Callable from any thread.
   */
  private fun requestRouteCheck(s: RxSession) {
    if (s.held != null || s.decidedObs == null) return
    if (!s.routeCheckPending.compareAndSet(false, true)) return
    val app = applicationContext
    try {
      routeExec.execute {
        s.routeCheckPending.set(false)
        val decided = s.decidedObs
        if (s.held != null || decided == null) return@execute
        val now = try { InputsReader(app, prefs).observe(s.routed) } catch (e: Exception) { null } ?: return@execute
        if (routeObsStops(decided, now)) mainHandler.post { stopForRoute(s, "${now.route}/${now.category}") }
      }
    } catch (e: Exception) {
      s.routeCheckPending.set(false) // executor shut down: the service is going away
    }
  }

  private fun stopForRoute(s: RxSession, now: String) {
    if (rx !== s || s.held != null) return
    WalkieLog.i("route", "${s.msgId}: output changed ${s.decidedObs} → $now; stopping playback")
    switchToHeld(s, Level.SILENT, forcedOutcome = "route-changed", why = now, knock = false)
  }

  // ---------- held messages (spec §6.4) ----------

  /**
   * The message isn't played here: knock or buzz (at most once per friend per 60 s), count it in the held
   * notification, then keep the socket until the message ends so the relay sees it was delivered, and ack
   * with /held instead of /played.
   */
  private fun holdRx(s: RxSession, level: Level) = switchToHeld(s, level, forcedOutcome = null, why = null, knock = true)

  /**
   * Also used when a LOUD message can't go on (the route changed) or never made a sound: stops the player at
   * once (no tail), releases the volume, drops the rest of the audio and finishes like any held message.
   */
  private fun switchToHeld(s: RxSession, level: Level, forcedOutcome: String?, why: String?, knock: Boolean, notify: Boolean = true) {
    if (s.held != null) return
    s.held = level
    s.forcedOutcome = forcedOutcome
    s.why = why
    s.heldSince = SystemClock.elapsedRealtime()
    s.stopRouteWatch()
    if (s.decidedRoute != null) {
      // Doesn't wait for the player thread. The volume is given back only once the track is silent.
      s.player.abort { s.releaseLease() }
      emitLevelZero(s.msgId, "receiver")
    } else {
      s.releaseLease()
    }
    s.buffer.discard() // nothing more is played: don't keep the audio (it's in the relay's history)
    if (notify) {
      if (knock) try { Knock.playThrottled(this, prefs, s.from, level) } catch (e: Exception) { WalkieLog.i("held", "knock failed: ${e.message}") }
      try { HeldNotifier.onHeld(this, prefs, s.from, s.senderName) } catch (e: Exception) { WalkieLog.i("held", "notify failed: ${e.message}") }
      WalkieBus.emit("onTransmissionHeld", mapOf("msgId" to s.msgId, "from" to s.from, "level" to levelName(level)))
    }
    pollHeld(s)
  }

  private fun pollHeld(s: RxSession) {
    mainHandler.postDelayed({
      if (rx !== s) return@postDelayed // torn down
      val waited = SystemClock.elapsedRealtime() - s.heldSince
      if (s.buffer.isEnded() || waited >= HELD_MAX_WAIT_MS) finishHeld(s, gaveUp = !s.buffer.isEnded())
      else pollHeld(s)
    }, HELD_POLL_MS)
  }

  private fun postHeld(s: RxSession, outcome: String) {
    if (s.acked) return
    s.acked = true
    s.client.post("/held", JSONObject().put("deviceId", s.cfg.deviceId).put("msgId", s.msgId))
    DecisionLog.outcome(this, s.client, s.cfg.deviceId, s.msgId, outcome, s.why)
  }

  private fun finishHeld(s: RxSession, gaveUp: Boolean) {
    if (rx !== s) return
    WalkieLog.i("rx", "held ${s.msgId} at ${s.held} ended=${!gaveUp} truncated=${s.truncated}")
    postHeld(s, heldOutcome(s.forcedOutcome, gaveUp))
    WalkieBus.emit("onTransmissionEnded", mapOf("msgId" to s.msgId, "truncated" to s.truncated))
    teardownRx(s)
    rxScheduler.finish(s.msgId)?.let { beginRx(it) }
    updateForeground()
    stopIfIdle()
  }

  private fun finishRx(s: RxSession) {
    if (rx !== s || s.held != null) return // a held session finishes through finishHeld
    if (endAck(s.firstAudio) == "held") {
      // Never made a sound (track failed, gain refused, the socket died first): not heard, so not /played.
      val frames = s.buffer.framesReceived()
      WalkieLog.i("rx", "${s.msgId}: no audio was played ($frames frames received); holding it")
      // An empty message (nothing ever arrived) is acked quietly: no notification for nothing to listen to.
      val notify = noAudioNotifies(frames)
      switchToHeld(s, Level.SILENT, forcedOutcome = null, why = if (notify) "no-audio" else "empty", knock = false, notify = notify)
      return
    }
    s.stopRouteWatch()
    s.pipe.phases.durations().forEach { (k, v) -> s.marks.set(k, v) }
    s.marks.set("underruns", s.buffer.underruns.toLong())
    s.marks.set("catchUpMs", s.player.catchUpMs)
    val marks = s.marks.toMap()
    WalkieLog.i("rx", "done ${s.msgId} truncated=${s.truncated} skipped=${s.buffer.skippedFrames} marks=$marks")
    s.acked = true
    s.client.post("/played", JSONObject().put("deviceId", s.cfg.deviceId).put("msgId", s.msgId))
    DecisionLog.outcome(this, s.client, s.cfg.deviceId, s.msgId, "played")
    postMetrics(s.client, s.msgId, "receiver", marks)
    WalkieBus.emit("onTransmissionEnded", mapOf("msgId" to s.msgId, "truncated" to s.truncated))
    WalkieBus.emit("onLatencyMarks", mapOf("msgId" to s.msgId, "role" to "receiver", "marks" to marks))
    teardownRx(s)
    rxScheduler.finish(s.msgId)?.let { beginRx(it) }
    updateForeground()
    stopIfIdle()
  }

  private fun teardownRx(s: RxSession) {
    s.stopRouteWatch()
    s.player.stop()
    s.releaseLease() // after the player has stopped writing
    emitLevelZero(s.msgId, "receiver") // after the player thread is joined: nothing can follow it
    s.pipe.close()
    if (rx === s) rx = null
    releaseWakeLockIfIdle()
  }

  private fun levelName(l: Level) = when (l) {
    Level.SILENT -> "silent"
    Level.BUZZ -> "buzz"
    Level.SOUND_ID -> "soundId"
    Level.LOUD -> "loud"
  }

  // ---------- live RX (live talk spec §6.2, §7) ----------

  private inner class LiveRxSession(val cfg: WalkieConfig, val pipe: RxPipe, val from: String) {
    val msgId get() = pipe.msgId
    private val meter = LevelMeter { WalkieBus.emit("onLevel", mapOf("msgId" to msgId, "role" to "receiver", "level" to it.toDouble())) }
    var played = false
    val player = Player(
      pipe.buffer,
      onStarted = { pipe.marks.mark("audioActive") },
      onFirstAudio = { seq ->
        played = true
        pipe.marks.mark("firstAudioOut")
        pipe.marks.set("firstWordSeq0Played", if (seq == 0L) 1 else 0)
      },
      onDrained = { mainHandler.post { finishLiveRx(this) } },
      onError = { msg -> WalkieBus.emit("onError", mapOf("code" to "E_PLAYBACK", "message" to msg)) },
      onFrameWritten = { meter.push(it, SystemClock.elapsedRealtime()) },
      attributes = LiveAudio.attributes(),
      fadeMs = 0,
      loudener = prefs.loudness.loudener(),
    )
  }

  /**
   * A friend who is here is talking to us live: no gate (we're in the app, in front of the screen, spec §5.6),
   * no queue, a small playout buffer, call audio. Several can play at once (the friend plus a tapped message).
   */
  private fun startLiveRx(cfg: WalkieConfig, msgId: String, from: String, senderName: String, at: Long) {
    if (liveRx.containsKey(msgId)) return
    val buffer = JitterBuffer(preRollMs = LIVE_PREROLL_MS, dropSilenceAboveMs = LIVE_TARGET_MS)
    val pipe = RxPipe(RelayClient(cfg), msgId, Marks(msgId, "receiver").apply { markAt("woken", at) }, buffer)
    val s = LiveRxSession(cfg, pipe, from)
    liveRx[msgId] = s
    acquireWakeLock()
    WalkieLog.i("live", "incoming $msgId from $from")
    WalkieBus.emit("onIncomingTransmission", mapOf("msgId" to msgId, "from" to from, "senderName" to senderName, "live" to true))
    pipe.open()
    LiveAudio.enter(this)
    s.player.start()
    updateForeground()
  }

  private fun finishLiveRx(s: LiveRxSession) {
    if (liveRx[s.msgId] !== s) return
    liveRx.remove(s.msgId)
    s.player.stop()
    s.pipe.close()
    LiveAudio.exit()
    emitLevelZero(s.msgId, "receiver")
    val marks = s.pipe.marks.apply {
      set("live", 1)
      set("underruns", s.pipe.buffer.underruns.toLong())
      set("droppedSilent", s.pipe.buffer.droppedSilent.toLong())
    }.toMap()
    // A latched utterance has no message row; /played is a harmless no-op for it on the relay.
    if (s.played) s.pipe.client.post("/played", JSONObject().put("deviceId", s.cfg.deviceId).put("msgId", s.msgId))
    postMetrics(s.pipe.client, s.msgId, "receiver", marks)
    WalkieBus.emit("onTransmissionEnded", mapOf("msgId" to s.msgId, "truncated" to s.pipe.truncated))
    releaseWakeLockIfIdle()
    updateForeground()
    stopIfIdle()
  }

  // ---------- live calls over /ctl (live talk latency plan: warm call audio, no per-utterance setup) ----------

  /**
   * A live "incoming" with a stream number, straight from /ctl while the service is running: no intent
   * round-trip. Runs on the ctl socket's reader thread — synchronous, so the frames that follow land in the
   * right buffer. False when it couldn't be handled (the caller starts us the usual way and EarlyCtl holds).
   */
  fun onCtlIncoming(cfg: WalkieConfig, stream: Long, msgId: String, from: String, senderName: String, at: Long): Boolean {
    return try {
      startLiveStreamRx(cfg, stream, msgId, from, senderName, at)
      true
    } catch (e: Exception) {
      WalkieLog.i("live", "direct incoming for $msgId failed: ${e.message}")
      false
    }
  }

  /** One frame of a live /ctl stream (ctl reader thread). False: the stream isn't ours (yet) — hold it. */
  @Synchronized fun onCtlFrame(stream: Long, frame: AudioFrame): Boolean {
    val call = liveStreams[stream] ?: return false
    call.frame(frame)
    return true
  }

  /** The stream's frames were all sent (ctl reader thread). False: not ours — mark it held in EarlyCtl. */
  @Synchronized fun onCtlStreamEnd(stream: Long, msgId: String, truncated: Boolean): Boolean {
    val call = liveStreams.remove(stream) ?: return false
    call.streamEnded(stream, truncated)
    return true
  }

  /** A live stream arrived over /ctl: the friend's call, kept warm across this and the next utterances. */
  @Synchronized private fun startLiveStreamRx(cfg: WalkieConfig, stream: Long, msgId: String, from: String, senderName: String, at: Long) {
    if (liveStreams.containsKey(stream)) return // a direct delivery and its intent fallback, at worst
    val existing = liveCalls[from]
    val call: CallRx
    val created: Boolean
    if (existing != null) {
      call = existing
      created = false
    } else {
      call = CallRx(cfg, from, mainHandler, onUtteranceDone = ::callUtteranceDone, onDead = ::callDead, loudener = prefs.loudness.loudener())
      call.player.start()
      liveCalls[from] = call
      created = true
    }
    liveStreams[stream] = call
    call.begin(stream, msgId, at)
    // Frames that arrived while the service spun up (or raced its registration) adopt now.
    EarlyCtl.take(stream)?.let { held ->
      for (f in held.frames) call.frame(f)
      if (held.ended) call.streamEnded(stream, held.truncated)
    }
    acquireWakeLock()
    WalkieLog.i("live", "stream $stream ($msgId) from $from over ctl")
    WalkieBus.emit("onIncomingTransmission", mapOf("msgId" to msgId, "from" to from, "senderName" to senderName, "live" to true))
    mainHandler.post {
      if (created) LiveAudio.enter(this)
      cancelCallTimer(from)
      updateForeground()
    }
  }

  /** An utterance of a call played out (main thread): re-arm the call's teardown, say we're still live. */
  private fun callUtteranceDone(call: CallRx) {
    if (liveCalls[call.from] !== call) return
    cancelCallTimer(call.from)
    // Latched: the call survives long pauses (the stretch is open). A plain live message: close sooner.
    val ms = if (LiveLatch.state.partner() == call.from) LATCHED_KEEP_MS else CALL_IDLE_MS
    val r = Runnable { teardownCall(call.from) }
    callTimers[call.from] = r
    mainHandler.postDelayed(r, ms)
    updateForeground()
  }

  /** The call's track died mid-call (main thread): tear it down; the next utterance starts a fresh one. */
  private fun callDead(call: CallRx) {
    if (liveCalls[call.from] === call) teardownCall(call.from)
  }

  @Synchronized private fun teardownCall(from: String) {
    cancelCallTimer(from)
    val call = liveCalls.remove(from) ?: return
    val it = liveStreams.entries.iterator()
    while (it.hasNext()) if (it.next().value === call) it.remove()
    call.stop()
    LiveAudio.exit()
    WalkieLog.i("live", "call with $from closed")
    emitLevelZero(call.msgId ?: "", "receiver")
    updateForeground()
    releaseWakeLockIfIdle()
    stopIfIdle()
  }

  private fun cancelCallTimer(from: String) {
    callTimers.remove(from)?.let(mainHandler::removeCallbacks)
  }

  // ---------- TX ----------

  /**
   * One press (and, if latched, everything until unlatch). [msgId] is the first message's id: JS follows levels
   * by it. Latched talk is cut into utterances by [segmenter], each its own /tx message — rolled onto the
   * same socket when the relay supports it (RelayCaps.txRoll). Capture-thread state ([socket], [seq],
   * [segmenter]) is touched under the session's lock.
   */
  private inner class TxSession(val cfg: WalkieConfig, val to: String, val msgId: String, var socket: TxSocket?, val marks: Marks, val live: Boolean) {
    lateinit var capture: Capture
    var seq = 0L
    var segmenter: Segmenter? = null
    @Volatile var latched = false
    var liveAudio = false
    /** The utterance in flight, if any: its id and marks (for the sender's per-utterance latency report). */
    private var uttId: String? = null
    private var uttMarks: Marks? = null

    @Synchronized fun onFrame(f: AudioFrame) {
      val seg = segmenter
      if (seg == null) {
        socket?.sendFrame(AudioFrame(seq++, f.captureOffsetMs, f.payload))
        return
      }
      for (a in seg.push(f.payload)) apply(a)
    }

    @Synchronized fun startLatch() {
      if (segmenter == null) segmenter = Segmenter(startInUtterance = socket != null)
      latched = true
    }

    /** Ends the current utterance (if any) and stops segmenting. */
    @Synchronized fun finish() {
      segmenter?.finish()?.forEach { apply(it) }
      segmenter = null
      socket?.end()
      socket = null
    }

    /**
     * The press's own marks carried onto each utterance (their clocks are the same session's), so an
     * utterance's latency line anchors exactly like the press's did — including the steady sample's
     * sender→relay leg.
     */
    private fun utteranceMarks(id: String): Marks {
      val m = Marks(id, "sender")
      val base = marks.toMap()
      for (k in listOf("press", "mic", "micCreated", "micStarted")) base[k]?.let { m.set(k, it) }
      return m
    }

    private fun apply(a: Segmenter.Action) {
      when (a) {
        is Segmenter.Action.Start -> {
          val id = java.util.UUID.randomUUID().toString()
          seq = 0
          val um = utteranceMarks(id)
          uttId = id
          uttMarks = um
          val start = TxStart.json(cfg, to, id, mode = "live")
          // One send socket for the whole call: the next utterance rolls on the one already open (the
          // relay said it can, RelayCaps.txRoll), skipping a TLS handshake per sentence. A dead or absent
          // socket connects fresh, as before.
          val have = socket
          if (have != null && have.begin(start, TxStart.listener(id, um))) {
            WalkieLog.i("tx", "utterance $id → $to (rolled)")
          } else {
            socket = RelayClient(cfg).openTx(start, TxStart.listener(id, um))
            WalkieLog.i("tx", "utterance $id → $to")
          }
          for (p in a.preRoll) socket?.sendFrame(AudioFrame(seq, seq * Capture.FRAME_MS, p).also { seq++ })
        }
        is Segmenter.Action.Frame -> socket?.sendFrame(AudioFrame(seq, seq * Capture.FRAME_MS, a.pcm).also { seq++ })
        Segmenter.Action.End -> {
          // Ends the utterance; rolled, the socket stays open for the next one of this call.
          socket?.end(roll = RelayCaps.txRoll)
          val id = uttId
          val marks = uttMarks
          uttId = null
          uttMarks = null
          if (id != null && marks != null) postMetrics(RelayClient(cfg), id, "sender", marks.toMap())
        }
      }
    }
  }

  /** Hands-free (live talk spec §5.3): keep the mic open after release, cut into utterances. */
  private fun latch(to: String) {
    val s = tx ?: return
    if (s.to != to || s.latched) return
    if (!ControlLink.latch(to, true)) {
      WalkieLog.i("tx", "latch to $to not sent (no control socket)")
      WalkieBus.emit("onLatch", mapOf("by" to s.cfg.deviceId, "with" to to, "on" to false, "rejected" to "offline"))
      return
    }
    s.startLatch()
    WalkieLog.i("tx", "latched to $to")
  }

  private fun startTx(cfg: WalkieConfig, to: String, msgId: String, pressAt: Long, live: Boolean = false) {
    tx?.let { stopTx() }
    // Normally the button handler already sent "start" (EarlyTx); otherwise send it from here.
    val early = EarlyTx.take(msgId)
    val marks = early?.marks ?: Marks(msgId, "sender").apply { markAt("press", pressAt) }
    val socket = if (early != null && early.socket.usable) {
      early.socket
    } else {
      // The early socket died between the press and now (or there was none): send "start" again on a fresh one.
      early?.socket?.close()
      TxStart.begin(SpareTx.take(cfg), { RelayClient(cfg).connectTx() }, TxStart.json(cfg, to, msgId), TxStart.listener(msgId, marks))
    }
    val s = TxSession(cfg, to, msgId, socket, marks, live)
    // Live talk always uses the voice-call source: it's what turns the platform echo canceller on (spec §7.1).
    val micSource = if (live) android.media.MediaRecorder.AudioSource.VOICE_COMMUNICATION else Capture.sourceFor(prefs.micSource)
    if (live) {
      LiveAudio.enter(this)
      s.liveAudio = true
    }
    val meter = LevelMeter { WalkieBus.emit("onLevel", mapOf("msgId" to msgId, "role" to "sender", "level" to it.toDouble())) }
    s.capture = Capture(
      onFrame = {
        s.onFrame(it)
        try { meter.push(it.payload, SystemClock.elapsedRealtime()) } catch (_: Exception) {}
      },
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
      source = micSource,
      prebuilt = MicPrewarm.take(micSource),
    )
    tx = s
    acquireWakeLock()
    updateForeground()
    s.capture.start()
    WalkieLog.i("tx", "start $msgId → $to${if (live) " (live)" else ""}")
  }

  private fun emitLevelZero(msgId: String, role: String) {
    WalkieBus.emit("onLevel", mapOf("msgId" to msgId, "role" to role, "level" to 0.0))
  }

  private fun stopTx() {
    val s = tx ?: return
    tx = null
    s.capture.stop()
    emitLevelZero(s.msgId, "sender")
    s.finish()
    if (s.latched) {
      ControlLink.latch(s.to, false)
      WalkieLog.i("tx", "unlatched from ${s.to}")
    }
    if (s.liveAudio) LiveAudio.exit()
    MicPrewarm.refresh() // the released recorder is gone: build the next one (only if the app is visible)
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
    // The control socket is shared with live-talk presence (ControlLink); "incoming" comes back as ACTION_RX.
    ControlLink.setWarm(this, cfg, on)
    WalkieLog.i("warm", if (on) "on as ${cfg.deviceId} → ${cfg.relayUrl}" else "off")
  }

  // ---------- foreground / lifecycle ----------

  private fun updateForeground(pendingRx: Boolean = false, pendingTx: Boolean = false) {
    val listening = rx != null || liveRx.isNotEmpty() || liveCalls.isNotEmpty() || pendingRx || prefs.warmMode
    val talking = tx != null || pendingTx
    var types = 0
    if (listening || !talking) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    if (talking) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    val text = when {
      tx != null || pendingTx -> "Talking…"
      rx != null -> "${rx!!.senderName} is talking…"
      liveRx.isNotEmpty() || liveCalls.isNotEmpty() -> "Talking live…"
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
        ControlLink.setWarm(this, prefs.config, false)
        WalkieBus.emit("onError", mapOf("code" to "E_WARM_STOPPED", "message" to "Warm mode was turned off: Android refused to keep the service in the foreground"))
      }
    }
  }

  private fun stopIfIdle() {
    if (rx == null && tx == null && liveRx.isEmpty() && liveCalls.isEmpty() && !prefs.warmMode) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    rx?.let {
      // Held but not acked yet: ack now (fire-and-forget) so the relay doesn't send a missed push for it.
      if (it.held != null) {
        if (it.why == null) it.why = "destroyed"
        postHeld(it, heldOutcome(it.forcedOutcome, gaveUp = false))
      }
      teardownRx(it)
    }
    tx?.let { stopTx() }
    for (l in liveRx.values.toList()) finishLiveRx(l)
    for (f in liveCalls.keys.toList()) teardownCall(f)
    EarlyCtl.clear()
    routeExec.shutdownNow()
    wakeLock?.let { if (it.isHeld) it.release() }
    super.onDestroy()
  }

  private fun buildNotification(text: String): Notification {
    val launch = packageManager.getLaunchIntentForPackage(packageName)
    val pi = launch?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("Ping")
      .setContentText(text)
      .setOngoing(true)
      .setSilent(true)
      .setContentIntent(pi)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  private fun acquireWakeLock() {
    val wl = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ping:walkie").also { it.setReferenceCounted(false); wakeLock = it }
    wl.acquire(10 * 60 * 1000L) // safety timeout
  }

  private fun releaseWakeLockIfIdle() {
    if (rx == null && tx == null && liveRx.isEmpty() && liveCalls.isEmpty()) wakeLock?.let { if (it.isHeld) it.release() }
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
    const val ACTION_RX_LIVE = "expo.modules.walkieservice.RX_LIVE"
    const val ACTION_LATCH = "expo.modules.walkieservice.LATCH"
    const val ACTION_UNLATCHED = "expo.modules.walkieservice.UNLATCHED"
    const val EXTRA_LIVE = "live"
    /** The relay stream number when a live "incoming" arrived over /ctl (-1: replay over /rx, as before). */
    const val EXTRA_STREAM = "stream"
    /** Live talk playout (spec §7.2): start after ~80 ms, drop quiet frames while more than 200 ms is queued. */
    private const val LIVE_PREROLL_MS = 80
    private const val LIVE_TARGET_MS = 200
    /** A warm call survives pauses: latched (the stretch is open) it stays for a long silence, plain live less. */
    private const val LATCHED_KEEP_MS = 30_000L
    private const val CALL_IDLE_MS = 5_000L
    const val EXTRA_MSG_ID = "msgId"
    const val EXTRA_FROM = "from"
    const val EXTRA_SENDER_NAME = "senderName"
    const val EXTRA_TO = "to"
    const val EXTRA_AT = "at"
    const val EXTRA_ON = "on"
    private const val CHANNEL_ID = "walkie"
    private const val NOTIFICATION_ID = 4242
    private const val HELD_POLL_MS = 50L
    private const val HELD_MAX_WAIT_MS = 120_000L
    private const val ROUTE_TICK_MS = 500L
    private val mainHandler by lazy { android.os.Handler(android.os.Looper.getMainLooper()) }
    @Volatile private var instance: WalkieService? = null

    /** The running service, if any: /ctl live controls go straight to it (no intent round-trip). */
    fun running(): WalkieService? = instance

    /** Something is playing or being sent (sound IDs spec §5.3: moments stay quiet). Read from any thread. */
    fun isBusy(): Boolean = instance?.let { it.rx != null || it.tx != null || it.liveRx.isNotEmpty() || it.liveCalls.isNotEmpty() } ?: false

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
