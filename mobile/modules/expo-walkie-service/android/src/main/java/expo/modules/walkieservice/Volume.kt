package expo.modules.walkieservice

import android.content.Context
import android.database.ContentObserver
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import kotlin.math.roundToInt

/** Talkie's own playback levels, as fractions of the music stream's max index (spec §6.5). Tuned by ear on the Pixel. */
object VolumeLevels {
  const val HEADPHONES = 0.35f
}

/**
 * The user's loudness setting for playing out loud on the phone speaker. [speaker] and [knock] are fractions
 * of the music stream's max index; [raise] lets Talkie go above the user's own media volume (restored after);
 * [boostMb] is extra gain on the built-in loudspeaker only, via LoudnessEnhancer (which limits, so no clipping).
 * QUIET is the original behaviour: never above the user's volume, no boost. Headphones are not affected.
 */
enum class Loudness(val key: String, val speaker: Float, val knock: Float, val raise: Boolean, val boostMb: Int) {
  QUIET("quiet", 0.45f, 0.2f, false, 0),
  NORMAL("normal", 0.65f, 0.3f, true, 500),
  LOUD("loud", 0.8f, 0.4f, true, 900),
  MAX("max", 1.0f, 0.55f, true, 1500);

  companion object {
    val DEFAULT = LOUD
    fun of(key: String?): Loudness = values().firstOrNull { it.key == key } ?: DEFAULT
  }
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

/** Notifies of any change to the system volume settings while a session is active. */
interface VolumeWatch {
  fun start(onChange: () -> Unit)
  fun stop()
}

/**
 * Watches Settings.System, where AudioService persists stream volumes, so a volume key press during
 * playback is noticed even if the index is back where Talkie set it by the time a lease is released.
 * (AudioService persists with a short delay, so a notification may arrive a moment after the key press.)
 */
class SettingsVolumeWatch(ctx: Context) : VolumeWatch {
  private val resolver = ctx.applicationContext.contentResolver
  private var observer: ContentObserver? = null

  @Synchronized override fun start(onChange: () -> Unit) {
    if (observer != null) return
    val o = object : ContentObserver(Handler(Looper.getMainLooper())) {
      override fun onChange(selfChange: Boolean) = onChange()
    }
    try {
      resolver.registerContentObserver(Settings.System.CONTENT_URI, true, o)
      observer = o
    } catch (e: Exception) {
      WalkieLog.i("volume", "watch failed: ${e.message}")
    }
  }

  @Synchronized override fun stop() {
    observer?.let { try { resolver.unregisterContentObserver(it) } catch (_: Exception) {} }
    observer = null
  }
}

/**
 * The volume session that survives process death: written before Talkie changes the volume, cleared when
 * the session ends. If the process dies mid-playback, [reconcileVolume] puts the user's level back.
 */
class VolumeStore(private val store: KeyValueStore) {
  data class Saved(val userIndex: Int, val lastSet: Int)

  fun save(userIndex: Int, lastSet: Int) = store.putString(KEY, "$userIndex,$lastSet")

  fun load(): Saved? {
    val parts = store.getString(KEY)?.split(',') ?: return null
    val u = parts.getOrNull(0)?.toIntOrNull() ?: return null
    val l = parts.getOrNull(1)?.toIntOrNull() ?: return null
    return Saved(u, l)
  }

  fun clear() = store.putString(KEY, null)

  private companion object {
    const val KEY = "volume.session"
  }
}

private class VolumePrefsStore(ctx: Context) : KeyValueStore {
  private val sp = ctx.applicationContext.getSharedPreferences("expo-walkie-service.volume", Context.MODE_PRIVATE)
  override fun getString(key: String): String? = sp.getString(key, null)
  // commit() (sync): the process may die during playback, which is exactly the case this is for.
  override fun putString(key: String, value: String?) {
    sp.edit().apply { if (value == null) remove(key) else putString(key, value) }.commit()
  }
}

/**
 * At startup, before any session: if a previous process changed the volume and died, restore the user's
 * index, but only if the volume is still exactly what Talkie set. Always clears the saved session.
 */
fun reconcileVolume(store: VolumeStore, vol: AudioVolume) {
  val saved = store.load() ?: return
  try {
    if (saved.userIndex > 0 && vol.get() == saved.lastSet) vol.set(saved.userIndex)
  } catch (e: Exception) {
    WalkieLog.i("volume", "reconcile failed: ${e.message}")
  }
  store.clear()
}

/**
 * Talkie's hold on the music stream volume (spec §6.5), shared by every playback in the process so a knock
 * and a message that overlap don't restore over each other.
 *
 * - Each new session (first acquire after none are active) resets its state, then captures the user's index.
 * - The session's first acquire sets Talkie's level. With `raise` (the loudspeaker) it may go above the
 *   user's index, so playing out loud is clearly audible even when media volume is low; without it (headphones)
 *   it never goes above the user's index. Later acquires in the same session
 *   may only lower it, so overlapping playbacks never get louder mid-sound. A user index of 0 (muted) is
 *   never raised.
 * - Any sign that the user changed the volume during the session (a [VolumeWatch] change, or an index that
 *   isn't the one Talkie expects at an acquire) latches: Talkie stops touching the volume until the
 *   session ends and keeps the user's level.
 * - The last release restores the user's index only if nothing latched and the current index still equals
 *   the last index Talkie set.
 * - Fails closed: a lease is [Lease.ok] only if the volume is known to be at Talkie's level (or
 *   the user's own choice during this session). If reading or setting the volume threw, it isn't, and the
 *   caller must not play out loud.
 */
class VolumeArbiter(private val watch: VolumeWatch? = null, private val store: VolumeStore? = null) {
  private val lock = Any()
  private var active = 0
  private var vol: AudioVolume? = null
  private var userIndex: Int? = null
  private var lastSet: Int? = null
  private var userChanged = false

  /**
   * One playback's hold on the session. [ok] is false if Talkie couldn't confirm its level: don't play
   * out loud (Task 8 holds the message instead; the knock is skipped). Always [release] it.
   */
  inner class Lease internal constructor(val ok: Boolean) {
    private var released = false

    /** Idempotent. The last lease released ends the session (see [VolumeArbiter]). */
    fun release() = synchronized(lock) {
      if (released) return
      released = true
      active--
      if (active > 0) return
      endSession()
    }
  }

  private fun endSession() {
    try { watch?.stop() } catch (_: Exception) {}
    val v = vol
    val set = lastSet
    val user = userIndex
    var cleared = true
    if (v != null && set != null && user != null && !userChanged) {
      try {
        if (v.get() == set) v.set(user)
      } catch (e: Exception) {
        WalkieLog.i("volume", "restore failed: ${e.message}")
        cleared = false // leave it for reconcileVolume at the next start
      }
    }
    if (cleared) try { store?.clear() } catch (_: Exception) {}
    vol = null
    userIndex = null
    lastSet = null
    userChanged = false
  }

  /** The index Talkie expects right now: the last one it set, else the user's. */
  private fun expected(): Int? = lastSet ?: userIndex

  private fun onVolumeChange() = synchronized(lock) {
    val v = vol ?: return
    if (active == 0 || userChanged) return
    try {
      if (v.get() != expected()) userChanged = true
    } catch (_: Exception) {
      userChanged = true
    }
  }

  fun acquire(am: AudioVolume, fraction: Float, raise: Boolean = false): Lease = synchronized(lock) {
    val first = active == 0
    if (first) {
      vol = am
      userIndex = null
      lastSet = null
      userChanged = false
      try { watch?.start { onVolumeChange() } } catch (e: Exception) { WalkieLog.i("volume", "watch failed: ${e.message}") }
    }
    active++
    val ok = try {
      setLevel(vol ?: am, fraction, first, raise)
    } catch (e: Exception) {
      WalkieLog.i("volume", "acquire failed: ${e.message}")
      false
    }
    Lease(ok)
  }

  /**
   * Moves to Talkie's level: on the session's [first] acquire up (only if [raise]) or down, only down after that. True if the
   * volume is now at that level (or the user's choice).
   */
  private fun setLevel(v: AudioVolume, fraction: Float, first: Boolean, raise: Boolean): Boolean {
    val user = userIndex ?: v.get().also { userIndex = it }
    val current = v.get()
    if (current != expected()) userChanged = true
    if (user <= 0 || current <= 0) return true // never raised from 0; nothing loud can play
    if (userChanged) return true // the user set this level during the session: theirs to choose
    val level = if (raise) targetIndex(fraction, v.max) else minOf(targetIndex(fraction, v.max), user)
    val target = if (first) level else minOf(level, current)
    if (target == current) return true
    // Record what Talkie expects before setting, so its own change never looks like the user's.
    lastSet = target
    store?.save(user, target)
    v.set(target)
    return v.get() == target
  }
}

/** The process-wide [VolumeArbiter], backed by the music stream, a settings watch and persisted state. */
object VolumeSession {
  @Volatile private var shared: VolumeArbiter? = null

  private fun arbiter(ctx: Context): VolumeArbiter = shared ?: synchronized(this) {
    shared ?: VolumeArbiter(SettingsVolumeWatch(ctx), VolumeStore(VolumePrefsStore(ctx))).also { shared = it }
  }

  fun acquire(ctx: Context, fraction: Float, raise: Boolean = false): VolumeArbiter.Lease =
    arbiter(ctx).acquire(MusicStreamVolume(ctx.applicationContext), fraction, raise)

  /** Call once at process start (Task 8: service onCreate), before any playback. */
  fun reconcile(ctx: Context) = reconcileVolume(VolumeStore(VolumePrefsStore(ctx)), MusicStreamVolume(ctx.applicationContext))
}

/**
 * One playback's use of a volume session: [apply] takes a lease and returns [VolumeArbiter.Lease.ok]
 * (a second apply is ignored and returns the first result); [restore] releases it.
 */
class VolumeGuard(private val am: AudioVolume, private val arbiter: VolumeArbiter) {
  private var lease: VolumeArbiter.Lease? = null

  @Synchronized fun apply(fraction: Float): Boolean {
    lease?.let { return it.ok }
    return arbiter.acquire(am, fraction).also { lease = it }.ok
  }

  @Synchronized fun restore() {
    lease?.release()
    lease = null
  }
}
