package expo.modules.walkieservice

import android.os.Handler
import android.os.SystemClock
import org.json.JSONObject

/**
 * One friend's live call audio (the latency plan's "keep call audio warm for the whole call"): a single
 * [Player] — one AudioTrack in call-audio mode — fed by a single [JitterBuffer] for the whole call, utterance
 * after utterance. Each relay stream (incoming → frames → streamEnd) is [begin]-ed onto the buffer with its
 * seqs numbering from 0 again, so no mode switch, no track, no handshake per sentence: the first word of a
 * sentence plays a playout buffer behind the microphone, not a connection behind it.
 *
 * Frames arrive on the /ctl socket (see [ControlLink]) and are routed here by stream number, on the socket's
 * reader thread; [begin] may run there too (the frames that follow a control must land, whatever the main
 * thread is doing). Nothing audio-blocking touches the main thread. [WalkieService] owns the lifetime: call
 * audio mode, the foreground service, and the idle teardown.
 */
class CallRx(
  private val cfg: WalkieConfig,
  val from: String,
  private val main: Handler,
  /** Service bookkeeping once an utterance is played out (idle timer, foreground, wakelock). Main thread. */
  private val onUtteranceDone: (CallRx) -> Unit,
  /** The track died mid-call (error, or the abort path): tear the call down. Main thread. */
  private val onDead: (CallRx) -> Unit,
  loudener: Loudener?,
  private val clock: () -> Long = { SystemClock.elapsedRealtime() },
) {
  /** Live talk spec §7.2: start small, drop quiet frames to catch up; the target adapts (see JitterBuffer). */
  val buffer = JitterBuffer(preRollMs = PREROLL_MS, dropSilenceAboveMs = TARGET_MS)

  inner class Stream(val number: Long, val msgId: String, val marks: Marks) {
    var ended = false
    var truncated = false
    var played = false
    var finished = false
    var steadyDone = false
  }

  @Volatile private var current: Stream? = null
  /** When the current stream's last frame arrived (its stall watchdog arms from here). */
  @Volatile private var lastFrameAt = 0L
  private var stallWatch: Runnable? = null
  private val meter = LevelMeter { level ->
    WalkieBus.emit("onLevel", mapOf("msgId" to (current?.msgId ?: ""), "role" to "receiver", "level" to level.toDouble()))
  }

  val player = Player(
    buffer,
    onStarted = {},
    onFirstAudio = {},
    onDrained = { main.post { onDead(this) } },
    onError = { msg ->
      WalkieBus.emit("onError", mapOf("code" to "E_PLAYBACK", "message" to msg))
      main.post { onDead(this) }
    },
    onFrameWritten = { meter.push(it, clock()) },
    attributes = LiveAudio.attributes(),
    fadeMs = 0,
    loudener = loudener,
    keepAlive = true,
    onIdle = { main.post { finishIfDrained() } },
    onFrame = { f -> onPopped(f) },
  )

  /** A new utterance of the call (the relay's incoming, with its stream number). Ctl or main thread. */
  @Synchronized fun begin(number: Long, msgId: String, at: Long) {
    // The previous utterance never got its streamEnd (the relay restarted): it's over, truncated.
    current?.let { if (!it.finished) finish(it, truncated = true) }
    buffer.beginStream()
    val st = Stream(number, msgId, Marks(msgId, "receiver"))
    st.marks.markAt("woken", at)
    st.marks.mark("audioActive") // the track is already running or about to: no rx socket to wait for
    current = st
    lastFrameAt = clock()
    armStallWatch()
  }

  /** One frame of the current stream. Ctl thread. */
  fun frame(f: AudioFrame) {
    if (current == null) return // between streams, or a straggler after one ended: nothing to feed
    lastFrameAt = clock()
    buffer.push(f)
  }

  /** The stream's frames have all been sent (the relay's streamEnd). Ctl or main thread. */
  @Synchronized fun streamEnded(number: Long, truncated: Boolean) {
    val st = current ?: return
    if (st.number != number) return
    st.truncated = st.truncated || truncated
    st.ended = true
    buffer.markEnded()
    main.post { finishIfDrained() } // covers the already-drained case; a draining one gets the player's onIdle
  }

  /** The call is over: the service is tearing us down (main thread). */
  fun stop() {
    stallWatch?.let(main::removeCallbacks)
    stallWatch = null
    player.stop()
  }

  /** What the foreground notification should say while this call plays. */
  val msgId: String? get() = current?.msgId

  // ---- internals ----

  /** Player thread: first audio of an utterance, and the steady-delay sample frame. */
  private fun onPopped(f: AudioFrame) {
    val st = current ?: return
    if (!st.played) {
      st.played = true
      st.marks.mark("firstAudioOut")
      st.marks.set("firstWordSeq0Played", if (f.seq == 0L) 1 else 0)
    }
    if (!st.steadyDone && f.seq >= STEADY_SAMPLE_SEQ) {
      st.steadyDone = true
      st.marks.mark("steadyOut")
      st.marks.set("steadySeq", f.seq) // the relay timed this very frame's arrival (steadyFrameAt)
    }
  }

  /** Main thread: an utterance is over once its end is seen and its audio has all played out. */
  private fun finishIfDrained() {
    val st = current ?: return
    if (!st.ended || st.finished || !buffer.isDrained()) return
    finish(st, st.truncated)
  }

  /** Records the utterance and acks it. Main thread, or the ctl thread at a cut-off [begin]. */
  private fun finish(st: Stream, truncated: Boolean) {
    st.finished = true
    st.truncated = st.truncated || truncated
    if (current === st) current = null
    stallWatch?.let(main::removeCallbacks)
    stallWatch = null
    st.marks.set("live", 1)
    st.marks.set("underruns", buffer.underruns.toLong())
    st.marks.set("droppedSilent", buffer.droppedSilent.toLong())
    buffer.targetMs()?.let { st.marks.set("liveTargetMs", it.toLong()) }
    st.marks.set("catchUpMs", player.catchUpMs)
    val marks = st.marks.toMap()
    // A latched utterance has no message row; /played is a harmless no-op for it on the relay.
    if (st.played) RelayClient(cfg).post("/played", JSONObject().put("deviceId", cfg.deviceId).put("msgId", st.msgId))
    postMetrics(st.msgId, marks)
    WalkieBus.emit("onTransmissionEnded", mapOf("msgId" to st.msgId, "truncated" to st.truncated))
    WalkieBus.emit("onLatencyMarks", mapOf("msgId" to st.msgId, "role" to "receiver", "marks" to marks))
    WalkieBus.emit("onLevel", mapOf("msgId" to st.msgId, "role" to "receiver", "level" to 0.0))
    main.post { onUtteranceDone(this) }
  }

  /**
   * The current stream's stall watchdog (fires on the main thread): frames flow continuously within an
   * utterance, so a silence longer than [STALL_MS] means the relay died without its streamEnd — the
   * utterance is over, truncated, rather than the call waiting on it forever.
   */
  private fun armStallWatch() {
    stallWatch?.let(main::removeCallbacks)
    val r = Runnable {
      val st = current ?: return@Runnable
      if (st.finished) return@Runnable
      val silent = clock() - lastFrameAt
      if (silent >= STALL_MS) {
        WalkieLog.i("live", "stream ${st.number} ($st.msgId) stalled ${silent}ms: ending it truncated")
        st.truncated = true
        st.ended = true
        buffer.markEnded()
        finishIfDrained()
      } else {
        main.postDelayed(stallWatch ?: return@Runnable, STALL_MS - silent + 20)
      }
    }
    stallWatch = r
    main.postDelayed(r, STALL_MS)
  }

  /** Marks + RTT, anchored on the relay like every other report (spec §7). */
  private fun postMetrics(msgId: String, marks: Map<String, Long>) {
    val client = RelayClient(cfg)
    client.measureRtt { rtt ->
      client.post("/metrics", JSONObject().put("msgId", msgId).put("role", "receiver").put("rttMs", rtt).put("marks", JSONObject(marks)))
    }
  }

  companion object {
    /** 60 ms of playout before the first word: frames arrive in real time on an already-open socket. */
    const val PREROLL_MS = 60
    const val TARGET_MS = 160
    /** The relay times the 100th frame's arrival (seqs number from 0); we mark when that frame hit the speaker. */
    const val STEADY_SAMPLE_SEQ = 99L
    /** No frame for this long mid-utterance: the relay died without a streamEnd (a relay restart, a dead network). */
    const val STALL_MS = 15_000L
  }
}
