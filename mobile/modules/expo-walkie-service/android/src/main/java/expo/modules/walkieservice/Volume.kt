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

/** Milliseconds of audio heard, from AudioTrack.playbackHeadPosition (an unsigned 32-bit frame counter). */
fun heardMs(headFrames: Int, sampleRate: Int): Long = (headFrames.toLong() and 0xFFFFFFFFL) * 1000 / sampleRate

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
 * Talkie's hold on the music stream volume (spec §6.5), shared by every playback in the process so a knock
 * and a message that overlap don't restore over each other.
 *
 * - The first acquire captures the user's index. Every acquire may only lower the current index, never
 *   raise it, and never above the user's index.
 * - A user index of 0 is never raised: nothing is set and nothing is restored.
 * - The last release restores the captured user index only if the current index still equals the last
 *   index Talkie set. If the user changed the volume at any point during the session, Talkie stops
 *   touching it and keeps their level.
 */
class VolumeArbiter {
  private val lock = Any()
  private var active = 0
  private var vol: AudioVolume? = null
  private var userIndex = 0
  private var lastSet: Int? = null
  private var userChanged = false

  inner class Lease internal constructor() {
    private var released = false

    /** Idempotent. The last lease released restores the user's level (see [VolumeArbiter]). */
    fun release() = synchronized(lock) {
      if (released) return
      released = true
      active--
      if (active > 0) return
      val v = vol
      val set = lastSet
      try {
        if (v != null && set != null && !userChanged && v.get() == set) v.set(userIndex)
      } catch (e: Exception) {
        WalkieLog.i("volume", "restore failed: ${e.message}")
      }
      vol = null
      lastSet = null
      userChanged = false
    }
  }

  fun acquire(am: AudioVolume, fraction: Float): Lease = synchronized(lock) {
    try {
      if (active == 0) {
        vol = am
        userIndex = am.get()
        lastSet = null
        userChanged = false
      }
      val v = vol ?: am
      val current = v.get()
      if (current != (lastSet ?: userIndex)) userChanged = true
      if (userIndex > 0 && current > 0 && !userChanged) {
        val target = minOf(targetIndex(fraction, v.max), userIndex, current)
        if (target < current) {
          v.set(target)
          lastSet = target
        }
      }
    } catch (e: Exception) {
      WalkieLog.i("volume", "acquire failed: ${e.message}")
    }
    active++
    Lease()
  }
}

/** The process-wide [VolumeArbiter]. */
object VolumeSession {
  private val shared = VolumeArbiter()
  fun acquire(am: AudioVolume, fraction: Float): VolumeArbiter.Lease = shared.acquire(am, fraction)
}

/**
 * One playback's use of the shared volume session: [apply] takes a lease (a second apply is ignored),
 * [restore] releases it.
 */
class VolumeGuard(private val am: AudioVolume, private val arbiter: VolumeArbiter? = null) {
  private var lease: VolumeArbiter.Lease? = null

  @Synchronized fun apply(fraction: Float) {
    if (lease != null) return
    lease = arbiter?.acquire(am, fraction) ?: VolumeSession.acquire(am, fraction)
  }

  @Synchronized fun restore() {
    lease?.release()
    lease = null
  }
}
