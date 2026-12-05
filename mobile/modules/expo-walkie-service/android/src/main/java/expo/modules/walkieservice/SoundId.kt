package expo.modules.walkieservice

import org.json.JSONObject
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

// Sound IDs (spec 2026-12-05-sound-ids-design.md §7.1): a person's short signature sound, synthesized on the
// phone from a tiny recipe. Pure and deterministic, so every phone renders the same sound.

val SOUND_VOICES = listOf("marimba", "pluck", "bell", "whistle", "hum", "wood")
val SOUND_MOTIFS = listOf("up", "down", "updown", "downup", "knock", "triple", "climb", "fall")
val SOUND_PITCHES = listOf("low", "mid", "high")

data class SoundRecipe(val voice: String, val motif: String, val pitch: String)

/** A recipe from its JSON, or null for anything but a v1 recipe with known presets (the caller plays the knock). */
fun parseSoundRecipe(json: String?): SoundRecipe? {
  if (json.isNullOrBlank()) return null
  return try {
    val o = JSONObject(json)
    if (o.opt("v") != 1) return null
    val r = SoundRecipe(o.optString("voice"), o.optString("motif"), o.optString("pitch"))
    if (r.voice in SOUND_VOICES && r.motif in SOUND_MOTIFS && r.pitch in SOUND_PITCHES) r else null
  } catch (e: Exception) {
    null
  }
}

fun soundRecipeJson(r: SoundRecipe): String =
  JSONObject().put("v", 1).put("voice", r.voice).put("motif", r.motif).put("pitch", r.pitch).toString()

/** One note of a motif: a pentatonic scale step (0 = the root), when it starts and how long it rings. */
internal data class MotifNote(val step: Int, val startMs: Int, val lengthMs: Int)

/** Every motif ends by 900 ms. */
internal val MOTIF_NOTES: Map<String, List<MotifNote>> = mapOf(
  "up" to listOf(MotifNote(0, 0, 260), MotifNote(3, 170, 480)),
  "down" to listOf(MotifNote(3, 0, 260), MotifNote(0, 170, 480)),
  "updown" to listOf(MotifNote(0, 0, 220), MotifNote(3, 150, 220), MotifNote(1, 300, 460)),
  "downup" to listOf(MotifNote(3, 0, 220), MotifNote(0, 150, 220), MotifNote(2, 300, 460)),
  "knock" to listOf(MotifNote(0, 0, 160), MotifNote(0, 180, 360)),
  "triple" to listOf(MotifNote(2, 0, 130), MotifNote(2, 130, 130), MotifNote(2, 260, 420)),
  "climb" to listOf(MotifNote(0, 0, 200), MotifNote(1, 120, 200), MotifNote(2, 240, 200), MotifNote(4, 360, 480)),
  "fall" to listOf(MotifNote(4, 0, 200), MotifNote(2, 120, 200), MotifNote(1, 240, 200), MotifNote(0, 360, 480)),
)

private val PENTATONIC = intArrayOf(0, 2, 4, 7, 9) // major pentatonic, in semitones
private const val ROOT_MID_HZ = 523.25 // C5; low and high are an octave either side

/** The frequency of [step] on the scale at [pitch]. */
internal fun noteHz(step: Int, pitch: String): Double {
  val octave = Math.floorDiv(step, 5)
  val semis = 12 * octave + PENTATONIC[Math.floorMod(step, 5)]
  val root = when (pitch) { "low" -> ROOT_MID_HZ / 2; "high" -> ROOT_MID_HZ * 2; else -> ROOT_MID_HZ }
  return root * 2.0.pow(semis / 12.0)
}

/**
 * One note in [voice] at [hz], [n] samples long, as floats around ±1. Every voice has its own attack and a
 * release that reaches zero at the end, so notes start and stop without clicks. Partials above ~0.45 of the
 * sample rate are left out (no aliasing).
 */
internal fun renderNote(voice: String, hz: Double, n: Int, sampleRate: Int): FloatArray {
  val out = FloatArray(n)
  val nyq = 0.45 * sampleRate
  val attack = when (voice) { "whistle" -> 0.040; "hum" -> 0.030; "bell" -> 0.004; else -> 0.003 }
  val release = 0.030
  fun env(i: Int): Double {
    val t = i.toDouble() / sampleRate
    val tail = (n - 1 - i).toDouble() / sampleRate
    return min(1.0, t / attack) * min(1.0, tail / release)
  }
  // Sum of decaying partials: (ratio, amplitude, decay time in s).
  fun modal(partials: List<Triple<Double, Double, Double>>) {
    for ((ratio, amp, tau) in partials) {
      val f = hz * ratio
      if (f >= nyq) continue
      for (i in 0 until n) {
        val t = i.toDouble() / sampleRate
        out[i] += (amp * exp(-t / tau) * sin(2 * PI * f * t)).toFloat()
      }
    }
  }
  when (voice) {
    "marimba" -> modal(listOf(Triple(1.0, 1.0, 0.28), Triple(3.93, 0.35, 0.07), Triple(10.7, 0.10, 0.025)))
    "wood" -> modal(listOf(Triple(1.0, 1.0, 0.10), Triple(2.57, 0.30, 0.04), Triple(4.2, 0.12, 0.02)))
    "pluck" -> modal((1..8).map { k -> Triple(k.toDouble(), 1.0 / (k * k), 0.45 / k) })
    "bell" -> {
      // Two-operator FM: a modulator at 1.4×, its index falling from 2 to 0; fewer sidebands on high notes.
      val ratio = 1.4
      val index0 = 2.0 * min(1.0, 700.0 / hz)
      for (i in 0 until n) {
        val t = i.toDouble() / sampleRate
        val index = index0 * exp(-t / 0.18)
        out[i] = (exp(-t / 0.55) * sin(2 * PI * hz * t + index * sin(2 * PI * hz * ratio * t))).toFloat()
      }
    }
    "whistle" -> {
      // A sine with a gentle vibrato (5 Hz, ±1%) that fades in after the attack.
      var phase = 0.0
      for (i in 0 until n) {
        val t = i.toDouble() / sampleRate
        val depth = 0.01 * min(1.0, t / 0.12)
        phase += 2 * PI * hz * (1 + depth * sin(2 * PI * 5 * t)) / sampleRate
        out[i] = sin(phase).toFloat()
      }
    }
    "hum" -> {
      // Harmonics with a bump at the 4th: a soft, vowel-like tone.
      val weights = doubleArrayOf(1.0, 0.6, 0.35, 0.5, 0.2, 0.1)
      for ((k, w) in weights.withIndex()) {
        val f = hz * (k + 1)
        if (f >= nyq) continue
        for (i in 0 until n) out[i] += (w * sin(2 * PI * f * i / sampleRate)).toFloat()
      }
    }
    else -> throw IllegalArgumentException("unknown voice $voice")
  }
  for (i in 0 until n) out[i] = (out[i] * env(i)).toFloat()
  return out
}

/**
 * A recipe's audio: 16 kHz mono PCM16, under a second, with the peak at exactly [SOUND_ID_PEAK] so every sound
 * ID is equally loud. The notes' own envelopes start and end at zero; a 5 ms fade at each edge is a safety net.
 */
fun renderSoundId(r: SoundRecipe, sampleRate: Int = 16_000): ShortArray {
  val notes = MOTIF_NOTES[r.motif] ?: throw IllegalArgumentException("unknown motif ${r.motif}")
  require(r.voice in SOUND_VOICES) { "unknown voice ${r.voice}" }
  val total = notes.maxOf { it.startMs + it.lengthMs } * sampleRate / 1000
  val mix = FloatArray(total)
  for (note in notes) {
    val from = note.startMs * sampleRate / 1000
    val n = min(note.lengthMs * sampleRate / 1000, total - from)
    val pcm = renderNote(r.voice, noteHz(note.step, r.pitch), n, sampleRate)
    for (i in 0 until n) mix[from + i] += pcm[i]
  }
  val fade = sampleRate * 5 / 1000
  for (i in 0 until min(fade, total)) {
    val g = i.toFloat() / fade
    mix[i] *= g
    mix[total - 1 - i] *= g
  }
  val peak = mix.maxOf { abs(it) }
  if (peak == 0f) return ShortArray(total)
  val k = SOUND_ID_PEAK / peak
  return ShortArray(total) { (mix[it] * k).roundToInt().coerceIn(-SOUND_ID_PEAK, SOUND_ID_PEAK).toShort() }
}
