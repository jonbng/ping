package expo.modules.walkieservice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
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

/** The knock's pitch for a friend: stable, 440–880 Hz (spec §6.4, until sound IDs ship). */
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
  val amp = Short.MAX_VALUE * 0.5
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

/** The samples of a PCM16 mono WAV at [sampleRate], or null if it's anything else. */
fun parsePcm16MonoWav(bytes: ByteArray, sampleRate: Int): ShortArray? {
  if (bytes.size < 12) return null
  val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
  fun tag(at: Int) = String(bytes, at, 4, Charsets.US_ASCII)
  if (tag(0) != "RIFF" || tag(8) != "WAVE") return null
  var pos = 12
  var fmtOk = false
  while (pos + 8 <= bytes.size) {
    val id = tag(pos)
    val len = b.getInt(pos + 4)
    val body = pos + 8
    if (len < 0 || body + len > bytes.size) return null
    when (id) {
      "fmt " -> {
        if (len < 16) return null
        fmtOk = b.getShort(body).toInt() == 1 && b.getShort(body + 2).toInt() == 1 &&
          b.getInt(body + 4) == sampleRate && b.getShort(body + 14).toInt() == 16
        if (!fmtOk) return null
      }
      "data" -> {
        if (!fmtOk) return null
        val out = ShortArray(len / 2)
        for (i in out.indices) out[i] = b.getShort(body + i * 2)
        return out
      }
    }
    pos = body + len + (len and 1)
  }
  return null
}

/** The Sound ID knock and the Buzz for a held message (spec §6.4). */
object Knock {
  private const val SAMPLE_RATE = 16_000
  private const val MAX_WAV_BYTES = 256 * 1024 // ~8 s at 16 kHz; a sound ID is a few hundred ms

  /**
   * Plays the knock or buzz for [level], at most once per friend per 60 s. Returns true if it played
   * (and records the time); false if throttled or [level] is LOUD/SILENT.
   */
  fun playThrottled(ctx: Context, prefs: Prefs, friendId: String, level: Level, nowMs: Long = System.currentTimeMillis()): Boolean {
    if (level != Level.SOUND_ID && level != Level.BUZZ) return false
    if (!shouldKnock(nowMs, prefs.lastKnockMs(friendId))) return false
    prefs.setLastKnockMs(friendId, nowMs)
    play(ctx, friendId, level)
    return true
  }

  /** SOUND_ID → the cached sound ID or the knock; BUZZ → the friend's vibration; otherwise nothing. Doesn't block. */
  fun play(ctx: Context, friendId: String, level: Level) {
    when (level) {
      Level.SOUND_ID -> Thread({ playSound(ctx.applicationContext, friendId) }, "walkie-knock").start()
      Level.BUZZ -> buzz(ctx, friendId)
      Level.SILENT, Level.LOUD -> {}
    }
  }

  private fun soundFor(ctx: Context, friendId: String): ShortArray {
    // Only ever a local read: sound IDs are cached at friend sync, never fetched at wake.
    val f = File(File(ctx.filesDir, "sounds"), "$friendId.wav")
    if (!friendId.contains('/') && f.isFile && f.length() in 45..MAX_WAV_BYTES) {
      try {
        parsePcm16MonoWav(f.readBytes(), SAMPLE_RATE)?.takeIf { it.isNotEmpty() }?.let {
          fadeEdges(it, 0, it.size, SAMPLE_RATE * KNOCK_FADE_MS / 1000)
          return it
        }
        WalkieLog.i("knock", "unusable sound for $friendId; using the knock")
      } catch (e: Exception) {
        WalkieLog.i("knock", "sound read failed: ${e.message}")
      }
    }
    return knockPcm(knockPitchHz(friendId), SAMPLE_RATE)
  }

  private fun playSound(ctx: Context, friendId: String) {
    val pcm = soundFor(ctx, friendId)
    val guard = VolumeGuard(MusicStreamVolume(ctx))
    var track: AudioTrack? = null
    try {
      guard.apply(VolumeLevels.KNOCK_SPEAKER)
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
      track.play()
      val deadline = System.currentTimeMillis() + pcm.size * 1000L / SAMPLE_RATE + 500
      while (track.playbackHeadPosition < pcm.size && System.currentTimeMillis() < deadline) Thread.sleep(10)
    } catch (e: Exception) {
      WalkieLog.i("knock", "play failed: ${e.message}")
    } finally {
      track?.let {
        try { it.stop() } catch (_: Exception) {}
        it.release()
      }
      guard.restore()
    }
  }

  private fun buzz(ctx: Context, friendId: String) {
    try {
      val v: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        ctx.getSystemService(VibratorManager::class.java)?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        ctx.getSystemService(Vibrator::class.java)
      }
      if (v == null || !v.hasVibrator()) return
      val pattern = buzzPattern(friendId)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        v.vibrate(VibrationEffect.createWaveform(pattern, -1))
      } else {
        @Suppress("DEPRECATION")
        v.vibrate(pattern, -1)
      }
    } catch (e: Exception) {
      WalkieLog.i("knock", "buzz failed: ${e.message}")
    }
  }
}
