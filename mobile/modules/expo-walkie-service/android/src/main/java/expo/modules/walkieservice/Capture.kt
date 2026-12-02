package expo.modules.walkieservice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder

/**
 * Mic capture: 16 kHz mono PCM16, 20 ms frames (320 samples = 640 bytes).
 * [source] VOICE_COMMUNICATION gives the platform's echo cancellation / noise suppression; MIC starts plainer.
 * The talk cue ([onLive]) fires as soon as recording has started: from then on every sample is captured
 * and sent from frame 0, so the user can talk without waiting for the first full frame.
 * Caller must hold RECORD_AUDIO.
 */
class Capture(
  private val onFrame: (AudioFrame) -> Unit,
  private val onLive: () -> Unit,
  private val onError: (String) -> Unit = {},
  private val onCreated: () -> Unit = {},
  private val onStarted: () -> Unit = {},
  private val source: Int = MediaRecorder.AudioSource.VOICE_COMMUNICATION,
  private val prebuilt: AudioRecord? = null,
) {
  @Volatile private var running = false
  private var thread: Thread? = null

  @SuppressLint("MissingPermission")
  fun start() {
    if (running) return
    running = true
    thread = Thread({
      val rec = prebuilt ?: newRecord(source)
      onCreated()
      try {
        check(rec.state == AudioRecord.STATE_INITIALIZED) { "microphone unavailable (AudioRecord not initialized)" }
        rec.startRecording()
        check(rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "microphone busy (recording did not start)" }
        OwnRecording.add(rec.audioSessionId)
        onStarted()
        onLive() // Tmic, the talk cue
        var seq = 0L
        while (running) {
          val buf = ByteArray(FRAME_BYTES)
          var read = 0
          while (read < FRAME_BYTES && running) {
            val n = rec.read(buf, read, FRAME_BYTES - read)
            if (n < 0) throw IllegalStateException("AudioRecord.read error $n")
            read += n
          }
          if (read < FRAME_BYTES) break
          onFrame(AudioFrame(seq, seq * FRAME_MS, buf))
          seq++
        }
      } catch (e: Exception) {
        WalkieLog.i("capture", "error: ${e.message}")
        if (running) onError(e.message ?: e.toString())
      } finally {
        OwnRecording.remove(rec.audioSessionId)
        try { rec.stop() } catch (_: Exception) {}
        rec.release()
      }
    }, "walkie-capture").apply { priority = Thread.MAX_PRIORITY; start() }
  }

  /** Stops after the current 20 ms read; the last partial frame is dropped. */
  fun stop() {
    running = false
    thread?.join(200)
    thread = null
  }

  companion object {
    fun sourceFor(pref: String) =
      if (pref == "mic") MediaRecorder.AudioSource.MIC else MediaRecorder.AudioSource.VOICE_COMMUNICATION

    @SuppressLint("MissingPermission")
    fun newRecord(source: Int): AudioRecord {
      val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
      return AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, FRAME_BYTES * 4))
    }

    const val SAMPLE_RATE = 16_000
    const val FRAME_MS = 20L
    const val FRAME_BYTES = 640
  }
}
