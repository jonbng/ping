package expo.modules.walkieservice

import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

object Level {
  /** RMS of little-endian PCM16, normalised to 0..1 (RMS / 32768). */
  fun rms(pcm: ByteArray): Float {
    val n = pcm.size / 2
    if (n == 0) return 0f
    var sum = 0.0
    for (i in 0 until n) {
      val s = ((pcm[2 * i + 1].toInt() shl 8) or (pcm[2 * i].toInt() and 0xFF)).toShort().toInt()
      sum += s.toDouble() * s
    }
    return (sqrt(sum / n) / 32768.0).toFloat()
  }
}

/**
 * Throttled, smoothed loudness (0..1) with the relay's envelope curve (min(1, sqrt(rms) * 1.6)):
 * instant attack, x0.7 decay per emit. Not thread-safe: use from one thread.
 */
class LevelMeter(private val intervalMs: Long = 50, private val emit: (Float) -> Unit) {
  private var current = 0f
  private var lastEmitAt = Long.MIN_VALUE

  fun push(pcm: ByteArray, atMs: Long) {
    if (lastEmitAt != Long.MIN_VALUE && atMs - lastEmitAt < intervalMs) return
    lastEmitAt = atMs
    val level = min(1f, sqrt(Level.rms(pcm)) * 1.6f)
    current = max(level, current * 0.7f)
    emit(current)
  }
}
