package expo.modules.walkieservice

import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioRouting
import android.media.AudioTrack
import android.media.PlaybackParams
import android.media.audiofx.LoudnessEnhancer
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/**
 * Plays frames from a JitterBuffer through AudioTrack (16 kHz mono PCM16).
 * USAGE_MEDIA + CONTENT_TYPE_SPEECH by default: loudspeaker routing, not muted by the ringer switch (spec §7).
 *
 * Fades in over the first [fadeMs] of audio actually heard (spec §6.5). If the track refuses the initial
 * zero gain, the playback is aborted through [onError] rather than played at full gain.
 *
 * Player does not touch the stream volume. The caller owns the volume lease ([VolumeGuard] /
 * [VolumeSession]): it acquires it before [start] and must release it on every end path, namely
 * [onDrained] (which also follows an error), [onError], and its own call to [stop]. If the lease is not
 * [VolumeArbiter.Lease.ok], the caller must not start the Player at all: release the lease and hold the
 * message instead (fail closed). After [abort], release it in the abort's onSilenced callback.
 *
 * [onRouted] reports the device the track actually plays on: once right after play() (may be null if not yet
 * routed) and on every routing change, on the main thread for changes. The track's routed device is the source
 * of truth for "where is this playing".
 */
class Player(
  private val buffer: JitterBuffer,
  private val onStarted: () -> Unit,
  private val onFirstAudio: (seq: Long) -> Unit,
  private val onDrained: () -> Unit,
  private val onError: (String) -> Unit = {},
  private val onFrameWritten: (ByteArray) -> Unit = {},
  private val attributes: AudioAttributes = speechAttributes(),
  /** Linear fade-in over the first [fadeMs] of written audio (spec §6.5). 0 disables it. */
  private val fadeMs: Long = 300,
  private val onRouted: (AudioDeviceInfo?) -> Unit = {},
  /** Gain (millibels) added while the track plays on the built-in loudspeaker. 0 disables it. */
  private val speakerBoostMb: Int = 0,
) {
  @Volatile private var running = false
  /** Total time played faster than 1.0x (receiver mark catchUpMs). */
  @Volatile var catchUpMs = 0L
    private set
  private var thread: Thread? = null
  @Volatile private var fading = false
  @Volatile private var aborted = false
  /** Guards [current] between the player thread (build, play, release) and [abort] (silence). */
  private val trackLock = Any()
  private var current: AudioTrack? = null
  private var pendingSilenced: (() -> Unit)? = null
  private var boost: LoudnessEnhancer? = null

  fun start() {
    if (running) return
    running = true
    thread = Thread({ run() }, "walkie-player").apply { priority = Thread.MAX_PRIORITY; start() }
  }

  fun stop() {
    running = false
    thread?.join(300)
    thread = null
  }

  /**
   * Cuts the sound at once without waiting for the player thread: gain 0, pause, flush (which also frees a
   * write blocked on a full buffer). The player thread then exits without writing more and releases the track.
   * [onSilenced] runs once the track is known to be silent: right away if gain 0 and pause succeeded (or there
   * is no playing track), otherwise from the player thread after the track is released.
   */
  fun abort(onSilenced: () -> Unit = {}) {
    var silent: Boolean
    synchronized(trackLock) {
      aborted = true
      running = false
      val t = current
      silent = if (t == null) true else {
        val zero = try { t.setVolume(0f) == AudioTrack.SUCCESS } catch (_: Exception) { false }
        val paused = try { t.pause(); true } catch (_: Exception) { false }
        try { t.flush() } catch (_: Exception) {}
        zero && paused
      }
      if (!silent) pendingSilenced = onSilenced
    }
    if (silent) onSilenced()
  }

  private fun run() {
    var track: AudioTrack? = null
    var written = 0L // bytes
    try {
      track = buildTrack() // can throw (e.g. audio server busy): must not crash the process on a cold wake
      val t = track
      synchronized(trackLock) { current = t }
      attachBoost(t)
      try {
        t.addOnRoutingChangedListener(routing, Handler(Looper.getMainLooper()))
      } catch (e: Exception) {
        WalkieLog.i("player", "routing listener failed: ${e.message}")
      }
      play(t) { written += it }
      // Let the tail play out before releasing.
      val totalFrames = written / 2
      val deadline = System.currentTimeMillis() + 2_000
      while (running && track.playbackHeadPosition < totalFrames && System.currentTimeMillis() < deadline) {
        updateFade(track)
        Thread.sleep(10)
      }
    } catch (e: Exception) {
      WalkieLog.i("player", "error: ${e.message}")
      onError(e.message ?: e.toString())
    } finally {
      val silenced: (() -> Unit)?
      synchronized(trackLock) {
        current = null
        track?.let {
          try { it.removeOnRoutingChangedListener(routing) } catch (_: Exception) {}
          if (aborted) {
            try { it.setVolume(0f) } catch (_: Exception) {}
            try { it.pause(); it.flush() } catch (_: Exception) {}
          }
          try { it.stop() } catch (_: Exception) {}
          it.release()
        }
        boost?.let { try { it.release() } catch (_: Exception) {} }
        boost = null
        silenced = pendingSilenced
        pendingSilenced = null
      }
      silenced?.invoke()
      // Always end the session (even after an error) so the relay queue and foreground service move on.
      if (running) onDrained()
      running = false
    }
  }

  private fun buildTrack(): AudioTrack {
    val minBuf = AudioTrack.getMinBufferSize(Capture.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
    return AudioTrack.Builder()
      .setAudioAttributes(attributes)
      .setAudioFormat(
        AudioFormat.Builder()
          .setSampleRate(Capture.SAMPLE_RATE)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .build(),
      )
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(maxOf(minBuf, Capture.FRAME_BYTES * 4))
      .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
      .build()
  }

  private fun play(track: AudioTrack, onWritten: (Int) -> Unit) {
    // Pre-roll: wait until ~150 ms is buffered (or the message ended) so we don't stutter at the start.
    while (running && !buffer.isPrimed()) Thread.sleep(5)
    if (!running) return
    fading = fadeMs > 0
    // Fail closed: if the gain can't start at 0, don't play at full gain (throws to run(), which calls onError).
    if (fading && track.setVolume(0f) != AudioTrack.SUCCESS) throw IllegalStateException("fade-in: initial gain refused")
    synchronized(trackLock) {
      if (aborted) return
      track.play()
    }
    onStarted()
    try { track.routedDevice.let { applyBoost(it); onRouted(it) } } catch (_: Exception) {}
    var first = true
    val catchUp = CatchUp()
    var speed = 1.0f
    var catchUpEnabled = true
    var fastSince = 0L
    while (running) {
      val f = buffer.pop()
      if (f == null) {
        if (buffer.isDrained()) break
        updateFade(track)
        Thread.sleep(5) // underrun: let the track play silence until data arrives
        continue
      }
      if (first) { first = false; onFirstAudio(f.seq) }
      track.write(f.payload, 0, f.payload.size)
      onWritten(f.payload.size)
      updateFade(track)
      try { onFrameWritten(f.payload) } catch (_: Exception) {}
      if (catchUpEnabled) {
        val want = catchUp.speedFor(buffer.queuedMs())
        if (want != speed) {
          try {
            track.playbackParams = PlaybackParams().setSpeed(want).setPitch(1.0f)
            val now = SystemClock.elapsedRealtime()
            if (want > 1.0f) fastSince = now else catchUpMs += now - fastSince
            speed = want
          } catch (e: Exception) {
            // Some tracks (e.g. a low-latency fast track) refuse time stretching: stay at 1.0x.
            WalkieLog.i("player", "catch-up disabled: ${e.javaClass.simpleName}: ${e.message}")
            catchUpEnabled = false
          }
        }
      }
    }
    if (speed > 1.0f) catchUpMs += SystemClock.elapsedRealtime() - fastSince
  }

  /** Ramps the gain from the audio actually heard so far, until it reaches 1. */
  private val routing = AudioRouting.OnRoutingChangedListener { r ->
    try { applyBoost(r.routedDevice) } catch (_: Exception) {}
    try { onRouted(r.routedDevice) } catch (_: Exception) {}
  }

  /** Prepares the loudspeaker boost, disabled until [applyBoost] sees the track on the built-in speaker. */
  private fun attachBoost(track: AudioTrack) {
    if (speakerBoostMb <= 0) return
    boost = try {
      LoudnessEnhancer(track.audioSessionId).apply { setTargetGain(speakerBoostMb); enabled = false }
    } catch (e: Exception) {
      WalkieLog.i("player", "loudness boost unavailable: ${e.message}")
      null
    }
  }

  /** Boost only on the built-in loudspeaker: never in headphones or on a Bluetooth device. */
  private fun applyBoost(device: AudioDeviceInfo?) {
    val b = boost ?: return
    val on = device?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    try { if (b.enabled != on) b.enabled = on } catch (_: Exception) {}
  }

  private fun updateFade(track: AudioTrack) {
    if (!fading || aborted) return
    val g = fadeGain(heardMs(track.playbackHeadPosition, Capture.SAMPLE_RATE), fadeMs)
    // A failure mid-ramp leaves the gain lower, never higher: safe to ignore.
    try { track.setVolume(g) } catch (_: Exception) {}
    if (g >= 1f) fading = false
  }

  companion object {
    /** USAGE_MEDIA + CONTENT_TYPE_SPEECH: the default for live messages. */
    fun speechAttributes(): AudioAttributes = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
  }
}
