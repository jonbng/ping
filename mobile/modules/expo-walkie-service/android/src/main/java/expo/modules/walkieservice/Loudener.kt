package expo.modules.walkieservice

import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Makes speech loud inside the app (spec §6.5). A normal media volume stays where the user left it; only a
 * low speaker volume is raised, and that happens outside this class.
 * Speech sits well below full scale; this brings it up to near full scale with:
 *  - a compressor (above [thresholdDb], level rises 1/[ratio] as fast) that evens out loud and soft words,
 *  - [makeupDb] of gain on top, faded out below [floorDb] so room noise between words isn't lifted,
 *  - a peak limiter at [ceiling] (instant attack, smooth release), so nothing ever clips.
 * Streaming, PCM16 mono; state carries over from one frame to the next. [makeupDb] <= 0 passes audio through.
 * Not thread-safe: one per playback.
 */
class Loudener(
  private val makeupDb: Float,
  sampleRate: Int = Capture.SAMPLE_RATE,
  private val thresholdDb: Float = -24f,
  private val ratio: Float = 3f,
  private val floorDb: Float = -50f,
  private val ceiling: Float = 0.92f,
) {
  private val attack = coef(0.005f, sampleRate)
  private val release = coef(0.12f, sampleRate)
  private val limRelease = coef(0.05f, sampleRate)
  private var env = 0f
  private var lim = 1f

  val active: Boolean get() = makeupDb > 0f

  /** A processed copy of little-endian PCM16 [pcm]; the input is untouched. */
  fun process(pcm: ByteArray): ByteArray {
    if (!active) return pcm
    val out = pcm.copyOf()
    var i = 0
    while (i + 1 < out.size) {
      val s = ((out[i].toInt() and 0xFF) or (out[i + 1].toInt() shl 8)).toShort()
      val y = step(s)
      out[i] = (y.toInt() and 0xFF).toByte()
      out[i + 1] = (y.toInt() shr 8).toByte()
      i += 2
    }
    return out
  }

  /** Processes [pcm] in place. */
  fun process(pcm: ShortArray) {
    if (!active) return
    for (i in pcm.indices) pcm[i] = step(pcm[i])
  }

  private fun step(s: Short): Short {
    val x = s / 32768f
    val level = abs(x)
    env += (if (level > env) attack else release) * (level - env)
    val y = x * gainFor(env)
    val peak = abs(y) * lim
    lim = if (peak > ceiling) lim * ceiling / peak else lim + limRelease * (1f - lim)
    return (y * lim * 32767f).coerceIn(-32768f, 32767f).roundToInt().toShort()
  }

  /** Linear gain for envelope [e]: compression above the threshold plus make-up gain that fades out near the floor. */
  internal fun gainFor(e: Float): Float {
    val db = 20f * log10(maxOf(e, 1e-6f))
    val compress = if (db > thresholdDb) (thresholdDb + (db - thresholdDb) / ratio) - db else 0f
    val makeup = makeupDb * ((db - (floorDb - FLOOR_FADE_DB)) / FLOOR_FADE_DB).coerceIn(0f, 1f)
    return 10f.pow((compress + makeup) / 20f)
  }

  private companion object {
    const val FLOOR_FADE_DB = 12f
    fun coef(seconds: Float, sampleRate: Int): Float = 1f - exp(-1f / (seconds * sampleRate))
  }
}
