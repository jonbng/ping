package expo.modules.walkieservice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/** Stable 32-bit FNV-1a hash of a friend id (String.hashCode would do too, but this spreads short ids better). */
private fun idHash(id: String): Int {
  var h = 0x811C9DC5.toInt()
  for (b in id.toByteArray(Charsets.UTF_8)) {
    h = h xor (b.toInt() and 0xFF)
    h *= 0x01000193
  }
  return h
}

/** The knock's pitch for a friend: stable, 440–880 Hz. The fallback when a friend has no usable sound ID. */
fun knockPitchHz(friendId: String): Int = 440 + Math.floorMod(idHash(friendId), 441)

/**
 * A friend's vibration waveform for Buzz: `[0, on, off, on, ...]`, 2–4 pulses of 40–120 ms with 70 ms gaps,
 * under 600 ms in total. Stable per friend.
 */
fun buzzPattern(friendId: String): LongArray {
  val h = idHash(friendId)
  val pulses = 2 + Math.floorMod(h, 3)
  val maxPulse = if (pulses == 4) 90 else 120 // 4 × 90 + 3 × 70 = 570 < 600
  val out = LongArray(pulses * 2)
  for (i in 0 until pulses) {
    val bits = (h ushr (4 + i * 6)) and 0x3F
    out[i * 2] = if (i == 0) 0L else BUZZ_GAP_MS
    out[i * 2 + 1] = (40 + bits % (maxPulse - 40 + 1)).toLong()
  }
  return out
}

private const val BUZZ_GAP_MS = 70L
const val KNOCK_THROTTLE_MS = 60_000L
const val KNOCK_MS = 250
private const val KNOCK_FADE_MS = 30

/** One knock or buzz per friend per 60 s (spec §6.4). */
fun shouldKnock(nowMs: Long, lastMs: Long): Boolean = nowMs - lastMs >= KNOCK_THROTTLE_MS

/** Applies a linear fade-in and fade-out of [fadeMs] to [pcm] in place. */
private fun fadeEdges(pcm: ShortArray, from: Int, until: Int, fadeSamples: Int) {
  val n = until - from
  val f = min(fadeSamples, n / 2).coerceAtLeast(1)
  for (i in 0 until n) {
    val g = min(1f, min(i, n - 1 - i).toFloat() / f)
    pcm[from + i] = (pcm[from + i] * g).roundToInt().toShort()
  }
}

/**
 * The built-in knock: two short sine notes ([pitchHz], then a fourth below), 250 ms in total, each with a
 * 30 ms fade in and out, at half of full scale. 16 kHz mono PCM16 by default.
 */
fun knockPcm(pitchHz: Int, sampleRate: Int = 16_000): ShortArray {
  val total = sampleRate * KNOCK_MS / 1000
  val first = total * 11 / 25 // 110 ms, then 140 ms
  val out = ShortArray(total)
  val fade = sampleRate * KNOCK_FADE_MS / 1000
  val amp = Short.MAX_VALUE * 0.9
  fun note(from: Int, until: Int, hz: Double) {
    for (i in from until until) out[i] = (amp * sin(2 * PI * hz * (i - from) / sampleRate)).roundToInt().toShort()
    fadeEdges(out, from, until, fade)
  }
  note(0, first, pitchHz.toDouble())
  note(first, total, pitchHz * 3.0 / 4.0)
  return out
}

/** A minimal 16-bit mono PCM WAV file. */
fun pcm16Wav(samples: ShortArray, sampleRate: Int): ByteArray {
  val data = samples.size * 2
  val b = ByteBuffer.allocate(44 + data).order(ByteOrder.LITTLE_ENDIAN)
  b.put("RIFF".toByteArray()).putInt(36 + data).put("WAVE".toByteArray())
  b.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(sampleRate).putInt(sampleRate * 2)
    .putShort(2).putShort(16)
  b.put("data".toByteArray()).putInt(data)
  for (s in samples) b.putShort(s)
  return b.array()
}

/** The loudest sample a sound ID may have: half of full scale. */
const val SOUND_ID_PEAK = Short.MAX_VALUE / 2

/**
 * Runs [play] under a volume lease, only if the lease is ok (fail closed: if Ping couldn't confirm its
 * level, nothing plays). The lease is always released. Returns whether [play] ran.
 */
fun playIfVolumeOk(acquire: () -> VolumeArbiter.Lease, play: () -> Unit): Boolean {
  val lease = try { acquire() } catch (e: Exception) { return false }
  try {
    if (!lease.ok) return false
    play()
    return true
  } finally {
    lease.release()
  }
}

/** A friend's sound: their sound ID from its recipe, or the knock if there's no usable recipe. */
fun soundPcm(recipeJson: String?, friendId: String, sampleRate: Int = 16_000): ShortArray =
  parseSoundRecipe(recipeJson)?.let { renderSoundId(it, sampleRate) } ?: knockPcm(knockPitchHz(friendId), sampleRate)

/** Loudness (0..1, the LevelMeter curve) of each 50 ms of [pcm], for the blob's wobble while a sound plays. */
fun soundLevels(pcm: ShortArray, sampleRate: Int = 16_000): FloatArray {
  val win = sampleRate / 20
  val meter = mutableListOf<Float>()
  var i = 0
  while (i < pcm.size) {
    val end = min(pcm.size, i + win)
    val bytes = ByteArray((end - i) * 2)
    for (j in i until end) {
      bytes[2 * (j - i)] = (pcm[j].toInt() and 0xFF).toByte()
      bytes[2 * (j - i) + 1] = (pcm[j].toInt() shr 8).toByte()
    }
    meter.add(min(1f, kotlin.math.sqrt(Pcm.rms(bytes)) * 1.6f))
    i = end
  }
  return meter.toFloatArray()
}

/** The fixed sound for onboarding's "here's what you'll hear" step: nobody's in particular. */
val SAMPLE_SOUND = SoundRecipe("marimba", "updown", "mid")

/** Sound IDs, the knock fallback and the Buzz for a held or missed message (safety spec §6.4, sound IDs spec §7). */
object Knock {
  private const val SAMPLE_RATE = 16_000
  private val inFlight = mutableSetOf<String>()

  /**
   * Plays the knock or buzz for [level], at most once per friend per 60 s. Returns true if it was started;
   * false if throttled, already playing for this friend, or [level] is LOUD/SILENT. `lastKnockMs` is only
   * recorded once the sound or vibration has actually started, so a failed knock doesn't eat the window.
   */
  fun playThrottled(ctx: Context, prefs: Prefs, friendId: String, level: Level, nowMs: Long = System.currentTimeMillis()): Boolean {
    if (level != Level.SOUND_ID && level != Level.BUZZ) return false
    if (!shouldKnock(nowMs, prefs.lastKnockMs(friendId))) return false
    synchronized(inFlight) { if (!inFlight.add(friendId)) return false }
    play(ctx, friendId, level,
      onStarted = { prefs.setLastKnockMs(friendId, nowMs) },
      onDone = { synchronized(inFlight) { inFlight.remove(friendId) } })
    return true
  }

  /**
   * SOUND_ID → the friend's sound ID, or the knock without a usable one; BUZZ → the friend's vibration; otherwise nothing. Doesn't
   * block. [onStarted] runs once the sound or vibration has started; [onDone] always runs once it's over.
   */
  fun play(ctx: Context, friendId: String, level: Level, onStarted: () -> Unit = {}, onDone: () -> Unit = {}) {
    when (level) {
      Level.SOUND_ID -> try {
        Thread({ try { playSound(ctx.applicationContext, friendId, onStarted) } finally { onDone() } }, "walkie-knock").start()
      } catch (e: Exception) {
        WalkieLog.i("knock", "thread failed: ${e.message}")
        onDone()
      }
      Level.BUZZ -> try { if (buzz(ctx, friendId)) onStarted() } finally { onDone() }
      Level.SILENT, Level.LOUD -> onDone()
    }
  }

  /** Only ever a local read: recipes are synced from JS into Prefs, never fetched at wake. */
  private fun soundFor(ctx: Context, friendId: String): ShortArray =
    soundPcm(try { Prefs.of(ctx).friendSound(friendId) } catch (e: Exception) { null }, friendId, SAMPLE_RATE)

  /**
   * Plays a recipe at the Sound ID level (maker previews and in-app moments). Blocks until it's done; call it
   * off the main thread. [onLevel] gets the loudness every 50 ms while it plays. Returns whether it played.
   */
  fun playRecipe(ctx: Context, recipe: SoundRecipe, onLevel: (Float) -> Unit = {}): Boolean {
    val pcm = renderSoundId(recipe, SAMPLE_RATE)
    val levels = soundLevels(pcm, SAMPLE_RATE)
    var started = false
    var last = -1
    playPcmAtSoundLevel(ctx.applicationContext, pcm, { started = true }) { head ->
      val i = min(levels.size - 1, head / (SAMPLE_RATE / 20))
      if (i != last) {
        last = i
        onLevel(levels[i])
      }
    }
    onLevel(0f)
    return started
  }

  private fun playSound(ctx: Context, friendId: String, onStarted: () -> Unit) =
    playPcmAtSoundLevel(ctx, null, onStarted, friendId = friendId) {}

  /** [pcm], or the friend's sound when null, at the Sound ID level on the current route. */
  private fun playPcmAtSoundLevel(
    ctx: Context, pcm: ShortArray?, onStarted: () -> Unit, friendId: String? = null, onHead: (Int) -> Unit,
  ) {
    // Speaker: the loudener, and a low media volume is raised to the floor. In-ear, a track gain caps it.
    val prefs = Prefs.of(ctx)
    val route = try { InputsReader(ctx, prefs).currentRoute() } catch (_: Exception) { null }
    val inEar = route == Route.WIRED || route == Route.BT_HEADPHONES
    var gain = VolumeLevels.KNOCK
    val played = playIfVolumeOk({
      if (inEar) VolumeSession.inEar(ctx, route).let { (lease, g) -> gain *= g; lease }
      else VolumeSession.speaker(ctx, prefs.loudness)
    }) {
      val out = pcm?.copyOf() ?: soundFor(ctx, friendId!!)
      if (route == Route.SPEAKER) prefs.loudness.loudener().process(out)
      playPcm(out, gain, onStarted, onHead)
    }
    if (!played) WalkieLog.i("knock", "volume not confirmed; sound skipped for ${friendId ?: "a preview"}")
  }

  private fun playPcm(pcm: ShortArray, gain: Float, onStarted: () -> Unit, onHead: (Int) -> Unit = {}) {
    var track: AudioTrack? = null
    try {
      track = AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build(),
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build(),
        )
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(pcm.size * 2)
        .build()
      track.write(pcm, 0, pcm.size)
      // Fail closed: if the track won't take the lower gain, don't play it at full gain.
      if (track.setVolume(gain) != AudioTrack.SUCCESS) throw IllegalStateException("knock gain refused")
      track.play()
      onStarted()
      val deadline = System.currentTimeMillis() + pcm.size * 1000L / SAMPLE_RATE + 500
      while (track.playbackHeadPosition < pcm.size && System.currentTimeMillis() < deadline) {
        onHead(track.playbackHeadPosition)
        Thread.sleep(10)
      }
    } catch (e: Exception) {
      WalkieLog.i("knock", "play failed: ${e.message}")
    } finally {
      track?.let {
        try { it.stop() } catch (_: Exception) {}
        it.release()
      }
    }
  }

  /** True if the vibration was started. */
  private fun buzz(ctx: Context, friendId: String): Boolean {
    try {
      val v: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        ctx.getSystemService(VibratorManager::class.java)?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        ctx.getSystemService(Vibrator::class.java)
      }
      if (v == null || !v.hasVibrator()) return false
      val pattern = buzzPattern(friendId)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        v.vibrate(VibrationEffect.createWaveform(pattern, -1))
      } else {
        @Suppress("DEPRECATION")
        v.vibrate(pattern, -1)
      }
      return true
    } catch (e: Exception) {
      WalkieLog.i("knock", "buzz failed: ${e.message}")
      return false
    }
  }
}
