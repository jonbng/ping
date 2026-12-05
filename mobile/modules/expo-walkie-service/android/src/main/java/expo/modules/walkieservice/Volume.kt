package expo.modules.walkieservice

import android.content.Context
import android.database.ContentObserver
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import kotlin.math.pow
import kotlin.math.roundToInt

/** Ping's own playback levels (spec §6.5). Tuned by ear on the Pixel. */
object VolumeLevels {
  /** In-ear cap, as a fraction of the music stream's max index: never louder than this in headphones. */
  const val HEADPHONES = 0.35f
  /** The knock's track gain relative to a message: well below it (about -6 dB). */
  const val KNOCK = 0.5f
  /**
   * Speaker floor, as a fraction of the music stream's max index. While speaker audio plays, a stream
   * above mute and below this is raised to it, then put back. Half of max is audible on a table.
   */
  const val SPEAKER_MIN = 0.5f
}

/**
 * The user's loudness setting for playing out loud on the phone speaker: [makeupDb] of in-app gain through
 * [Loudener] (compressed and limited, so no clipping), and [speakerFloor] as the music-stream fraction a
 * low but not muted volume is raised to while that audio plays. QUIET plays the audio as it arrived and
 * does not touch the stream. Headphones are not affected: a low headphone volume stays where the user left it.
 */
enum class Loudness(val key: String, val makeupDb: Float, val speakerFloor: Float) {
  QUIET("quiet", 0f, 0f),
  NORMAL("normal", 10f, VolumeLevels.SPEAKER_MIN),
  LOUD("loud", 16f, VolumeLevels.SPEAKER_MIN),
  MAX("max", 22f, VolumeLevels.SPEAKER_MIN);

  fun loudener(): Loudener = Loudener(makeupDb)

  companion object {
    val DEFAULT = LOUD
    fun of(key: String?): Loudness = values().firstOrNull { it.key == key } ?: DEFAULT
  }
}

/**
 * Track gain that keeps in-ear playback at or below the [VolumeLevels.HEADPHONES] cap without touching the system
 * volume: the attenuation from the user's level ([userDb]) down to the cap's ([capDb]). 1 if the user is already
 * at or below the cap. Null if the curve can't tell the two apart although the user is above the cap (e.g.
 * Bluetooth absolute volume, where the headset does the attenuation): the caller then lowers the stream instead.
 */
fun inEarGain(userIndex: Int, capIndex: Int, userDb: Float, capDb: Float): Float? {
  if (userIndex <= capIndex) return 1f
  if (userDb.isNaN() || capDb.isNaN() || capDb.isInfinite() || userDb.isInfinite() || userDb <= capDb) return null
  return 10f.pow((capDb - userDb) / 20f).coerceIn(0f, 1f)
}

/** [inEarGain] for the current music stream on the in-ear [route]; null if it can't be read (API < 28 among others). */
fun readInEarGain(ctx: Context, route: Route?): Float? = try {
  if (Build.VERSION.SDK_INT < 28) null else {
    val am = ctx.getSystemService(AudioManager::class.java)
    val type = if (route == Route.WIRED) AudioDeviceInfo.TYPE_WIRED_HEADPHONES else AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
    val user = am.getStreamVolume(AudioManager.STREAM_MUSIC)
    val cap = targetIndex(VolumeLevels.HEADPHONES, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC))
    inEarGain(user, cap, am.getStreamVolumeDb(AudioManager.STREAM_MUSIC, user, type), am.getStreamVolumeDb(AudioManager.STREAM_MUSIC, cap, type))
  }
} catch (e: Exception) {
  WalkieLog.i("volume", "in-ear gain unavailable: ${e.message}")
  null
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
 * playback is noticed even if the index is back where Ping set it by the time a lease is released.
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
 * The volume session that survives process death: written before Ping changes the volume, cleared when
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
 * index, but only if the volume is still exactly what Ping set. Always clears the saved session.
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
 * Ping's hold on the music stream volume (spec §6.5), shared by every playback in the process so a knock
 * and a message that overlap don't restore over each other.
 *
 * - Each new session (first acquire after none are active) resets its state, then captures the user's index.
 * - The session's first acquire sets Ping's level. A fraction below 1 is a cap: it may lower the stream to
 *   that fraction of max, and never above the user's index (headphones). A [floor] above 0 may raise a stream
 *   that is above mute and below the floor (speaker); it never lowers a stream the user already has above
 *   the floor. Mute (index 0) is never changed. Later acquires in the same session may only lower it further,
 *   so overlapping playbacks never get louder mid-sound. A fraction of 1 and a floor of 0
 *   ([VolumeSession.observe]) never changes the volume: the lease then only confirms the volume can be read
 *   and watches for the user changing it.
 * - Any sign that the user changed the volume during the session (a [VolumeWatch] change, or an index that
 *   isn't the one Ping expects at an acquire) latches: Ping stops touching the volume until the
 *   session ends and keeps the user's level.
 * - The last release restores the user's index only if nothing latched and the current index still equals
 *   the last index Ping set.
 * - Fails closed: a lease is [Lease.ok] only if the volume is known to be at Ping's level (or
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
   * One playback's hold on the session. [ok] is false if Ping couldn't confirm its level: don't play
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

  /** The index Ping expects right now: the last one it set, else the user's. */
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

  fun acquire(am: AudioVolume, fraction: Float, floor: Float = 0f): Lease = synchronized(lock) {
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
      setLevel(vol ?: am, fraction, floor, first)
    } catch (e: Exception) {
      WalkieLog.i("volume", "acquire failed: ${e.message}")
      false
    }
    Lease(ok)
  }

  /**
   * A fraction below 1 caps the stream (never above the user's index). A [floor] above 0 lifts a speaker
   * playback that is above mute and below that floor. After the [first] acquire, only further down.
   * True if the volume is now at that level (or the user's choice).
   */
  private fun setLevel(v: AudioVolume, fraction: Float, floor: Float, first: Boolean): Boolean {
    val user = userIndex ?: v.get().also { userIndex = it }
    val current = v.get()
    if (current != expected()) userChanged = true
    if (user <= 0 || current <= 0) return true // muted: the user chose silence
    if (userChanged) return true // the user set this level during the session: theirs to choose
    val want = when {
      fraction < 1f -> minOf(targetIndex(fraction, v.max), user)
      floor > 0f -> maxOf(user, targetIndex(floor, v.max)).coerceAtMost(v.max)
      else -> if (first) user else current // no opinion: leave whatever the session already set
    }
    val target = if (first) want else minOf(want, current)
    if (target == current) return true
    // Record what Ping expects before setting, so its own change never looks like the user's.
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

  fun acquire(ctx: Context, fraction: Float, floor: Float = 0f): VolumeArbiter.Lease =
    arbiter(ctx).acquire(MusicStreamVolume(ctx.applicationContext), fraction, floor)

  /** A lease that leaves the volume where the user has it. Used in-ear, where the track gain is the cap. */
  fun observe(ctx: Context): VolumeArbiter.Lease = acquire(ctx, 1f)

  /**
   * Speaker playback. [Loudness.QUIET] leaves the stream alone. Any other setting raises a stream that is
   * above mute and below [Loudness.speakerFloor] up to that floor for the lease, then restores it.
   */
  fun speaker(ctx: Context, loudness: Loudness): VolumeArbiter.Lease = acquire(ctx, 1f, loudness.speakerFloor)

  /**
   * The lease for in-ear playback plus the track gain to play at: the cap as track gain if the curve can be
   * read ([readInEarGain]), otherwise the old way, lowering the stream to [VolumeLevels.HEADPHONES].
   */
  fun inEar(ctx: Context, route: Route?): Pair<VolumeArbiter.Lease, Float> {
    val g = readInEarGain(ctx, route)
    return if (g != null) observe(ctx) to g else acquire(ctx, VolumeLevels.HEADPHONES) to 1f
  }

  /** Call once at process start (Task 8: service onCreate), before any playback. */
  fun reconcile(ctx: Context) = reconcileVolume(VolumeStore(VolumePrefsStore(ctx)), MusicStreamVolume(ctx.applicationContext))
}

/**
 * One playback's use of a volume session: [apply] takes a lease and returns [VolumeArbiter.Lease.ok]
 * (a second apply is ignored and returns the first result); [restore] releases it.
 */
class VolumeGuard(private val am: AudioVolume, private val arbiter: VolumeArbiter) {
  private var lease: VolumeArbiter.Lease? = null

  @Synchronized fun apply(fraction: Float, floor: Float = 0f): Boolean {
    lease?.let { return it.ok }
    return arbiter.acquire(am, fraction, floor).also { lease = it }.ok
  }

  @Synchronized fun restore() {
    lease?.release()
    lease = null
  }
}
