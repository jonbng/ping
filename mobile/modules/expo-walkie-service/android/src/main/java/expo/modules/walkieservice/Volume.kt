package expo.modules.walkieservice

import android.content.Context
import android.media.AudioManager
import kotlin.math.roundToInt

/** Talkie's own playback levels, as fractions of the music stream's max index (spec §6.5). Tuned by ear on the Pixel. */
object VolumeLevels {
  const val SPEAKER = 0.45f
  const val HEADPHONES = 0.35f
  const val KNOCK_SPEAKER = 0.2f
}

/** The music stream index for [fraction] of [max], rounded, at least 1 and at most [max]. */
fun targetIndex(fraction: Float, max: Int): Int = (fraction * max).roundToInt().coerceIn(1, maxOf(1, max))

/** Linear fade-in gain: 0 at the start, 1 after [fadeMs], clamped. */
fun fadeGain(msSinceStart: Long, fadeMs: Long = 300): Float {
  if (fadeMs <= 0) return 1f
  return (msSinceStart.toFloat() / fadeMs).coerceIn(0f, 1f)
}

/** The music stream volume, abstracted so [VolumeGuard] can be tested on the JVM. */
interface AudioVolume {
  fun get(): Int
  fun set(i: Int)
  val max: Int
}

class MusicStreamVolume(ctx: Context) : AudioVolume {
  private val am = ctx.getSystemService(AudioManager::class.java)
  override fun get(): Int = am.getStreamVolume(AudioManager.STREAM_MUSIC)
  override fun set(i: Int) = am.setStreamVolume(AudioManager.STREAM_MUSIC, i, 0)
  override val max: Int get() = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
}

/**
 * Sets the music stream to Talkie's level for one playback and restores it afterwards (spec §6.5).
 * Never louder than the user's own index, never raises from 0, and never restores over a change the
 * user made during playback (the current index no longer equals the one Talkie set).
 */
class VolumeGuard(private val am: AudioVolume) {
  private var previous: Int? = null
  private var applied: Int? = null

  fun apply(fraction: Float) {
    try {
      val current = am.get()
      if (current <= 0) return
      val target = minOf(targetIndex(fraction, am.max), current)
      if (target != current) am.set(target)
      previous = current
      applied = target
    } catch (e: Exception) {
      WalkieLog.i("volume", "apply failed: ${e.message}")
    }
  }

  fun restore() {
    val prev = previous ?: return
    val set = applied ?: return
    previous = null
    applied = null
    try {
      if (prev != set && am.get() == set) am.set(prev)
    } catch (e: Exception) {
      WalkieLog.i("volume", "restore failed: ${e.message}")
    }
  }
}
