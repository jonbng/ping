package expo.modules.walkieservice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.PlaybackParams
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
 * message instead (fail closed).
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
) {
  @Volatile private var running = false
  /** Total time played faster than 1.0x (receiver mark catchUpMs). */
  @Volatile var catchUpMs = 0L
    private set
  private var thread: Thread? = null
  @Volatile private var fading = false
  @Volatile private var aborted = false
  @Volatile private var current: AudioTrack? = null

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

  /** Like [stop], but cuts the sound at once: what's already in the track is flushed, not played out. */
  fun abort() {
    aborted = true
    running = false
    // Silence now, from this thread; the player thread then flushes and releases the track.
    try { current?.pause() } catch (_: Exception) {}
    stop()
  }

  private fun run() {
    var track: AudioTrack? = null
    var written = 0L // bytes
    try {
      track = buildTrack() // can throw (e.g. audio server busy): must not crash the process on a cold wake
      current = track
      play(track) { written += it }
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
      current = null
      track?.let {
        if (aborted) try { it.pause(); it.flush() } catch (_: Exception) {}
        try { it.stop() } catch (_: Exception) {}
        it.release()
      }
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
    track.play()
    onStarted()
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
  private fun updateFade(track: AudioTrack) {
    if (!fading) return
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
