package expo.modules.walkieservice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.PlaybackParams
import android.os.SystemClock

/**
 * Plays frames from a JitterBuffer through AudioTrack (16 kHz mono PCM16).
 * USAGE_MEDIA + CONTENT_TYPE_SPEECH: loudspeaker routing, not muted by the ringer switch (spec §7).
 */
class Player(
  private val buffer: JitterBuffer,
  private val onStarted: () -> Unit,
  private val onFirstAudio: (seq: Long) -> Unit,
  private val onDrained: () -> Unit,
  private val onError: (String) -> Unit = {},
  private val onFrameWritten: (ByteArray) -> Unit = {},
) {
  @Volatile private var running = false
  /** Total time played faster than 1.0x (receiver mark catchUpMs). */
  @Volatile var catchUpMs = 0L
    private set
  private var thread: Thread? = null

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

  private fun run() {
    var track: AudioTrack? = null
    var written = 0L // bytes
    try {
      track = buildTrack() // can throw (e.g. audio server busy): must not crash the process on a cold wake
      play(track) { written += it }
      // Let the tail play out before releasing.
      val totalFrames = written / 2
      val deadline = System.currentTimeMillis() + 2_000
      while (running && track.playbackHeadPosition < totalFrames && System.currentTimeMillis() < deadline) Thread.sleep(10)
    } catch (e: Exception) {
      WalkieLog.i("player", "error: ${e.message}")
      onError(e.message ?: e.toString())
    } finally {
      track?.let {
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
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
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
        Thread.sleep(5) // underrun: let the track play silence until data arrives
        continue
      }
      if (first) { first = false; onFirstAudio(f.seq) }
      track.write(f.payload, 0, f.payload.size)
      onWritten(f.payload.size)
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
}
