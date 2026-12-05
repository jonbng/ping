package expo.modules.walkieservice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.core.content.ContextCompat

/**
 * Experiment (spec C2): while the app is visible, keep one *constructed* AudioRecord so a press only has to
 * call startRecording. It is never started here, so the mic is not live and nothing is recorded before the
 * press. Released when the app leaves the foreground. Reuses [SpareSlot] for the foreground/refill rules.
 */
object MicPrewarm {
  @Volatile private var appCtx: Context? = null

  private val slot = SpareSlot<Pair<Int, AudioRecord>>(
    factory = { build() },
    usable = { (source, rec) -> source == currentSource() && rec.state == AudioRecord.STATE_INITIALIZED },
    close = { it.second.release() },
    refillOnTake = false, // constructing an AudioRecord takes tens of ms: never on the press path
  )

  fun setForeground(ctx: Context, on: Boolean) {
    appCtx = ctx.applicationContext
    slot.setForeground(on)
  }

  /** Rebuild after a message ends, a permission grant or a mic-source change. */
  fun refresh() = slot.replace()

  /** Touch-down: rebuild only if no usable constructed AudioRecord is held. Never starts recording. */
  fun ensure() = slot.ensure()

  /** A ready AudioRecord for [source], or null (the caller constructs one). Call [refresh] when done talking. */
  fun take(source: Int): AudioRecord? {
    val (s, rec) = slot.take() ?: return null
    if (s == source) return rec
    rec.release()
    return null
  }

  private fun currentSource(): Int {
    val ctx = appCtx ?: return MediaRecorder.AudioSource.VOICE_COMMUNICATION
    return Capture.sourceFor(Prefs.of(ctx).micSource)
  }

  @SuppressLint("MissingPermission")
  private fun build(): Pair<Int, AudioRecord>? {
    val ctx = appCtx ?: return null
    if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return null
    return try {
      val source = currentSource()
      val rec = Capture.newRecord(source)
      if (rec.state == AudioRecord.STATE_INITIALIZED) source to rec else { rec.release(); null }
    } catch (e: Exception) {
      WalkieLog.i("mic", "prewarm failed: ${e.message}")
      null
    }
  }
}
