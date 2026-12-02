package expo.modules.walkieservice

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlin.math.sqrt

class LoudenerTest {
  private val rate = 16_000

  private fun tone(amp: Float, ms: Int, hz: Float = 300f) =
    ShortArray(rate * ms / 1000) { (amp * 32767 * sin(2 * PI * hz * it / rate)).toInt().toShort() }

  private fun rms(a: ShortArray, from: Int = 0) =
    sqrt(a.drop(from).sumOf { (it / 32768.0) * (it / 32768.0) } / (a.size - from)).toFloat()

  @Test fun quietPassesThrough() {
    val pcm = tone(0.1f, 100)
    val copy = pcm.copyOf()
    Loudener(0f).process(pcm)
    assertArrayEquals(copy, pcm)
  }

  @Test fun makesNormalSpeechLouder() {
    val pcm = tone(0.1f, 500) // about -23 dBFS RMS
    val before = rms(pcm, 4000)
    Loudener(10f).process(pcm)
    assertTrue("louder", rms(pcm, 4000) > before * 2)
  }

  @Test fun neverClips() {
    for (amp in listOf(0.05f, 0.3f, 1f)) {
      val pcm = tone(amp, 500)
      Loudener(14f).process(pcm)
      val peak = pcm.maxOf { abs(it.toInt()) }
      assertTrue("peak $peak at $amp", peak <= (0.92f * 32767).toInt() + 1)
    }
  }

  @Test fun doesNotLiftBackgroundNoise() {
    val pcm = tone(0.0005f, 500) // about -69 dBFS: room noise between words
    val before = rms(pcm, 4000)
    Loudener(14f).process(pcm)
    assertTrue("not lifted", rms(pcm, 4000) <= before * 1.05f)
  }

  @Test fun byteFramesMatchShortSamplesAndLeaveInputAlone() {
    val pcm = tone(0.2f, 40)
    val bytes = ByteArray(pcm.size * 2).also { b -> pcm.forEachIndexed { i, v -> b[2 * i] = v.toByte(); b[2 * i + 1] = (v.toInt() shr 8).toByte() } }
    val input = bytes.copyOf()
    val out = Loudener(10f).process(bytes)
    assertArrayEquals(input, bytes)
    val viaShorts = pcm.copyOf().also { Loudener(10f).process(it) }
    val decoded = ShortArray(pcm.size) { ((out[2 * it].toInt() and 0xFF) or (out[2 * it + 1].toInt() shl 8)).toShort() }
    assertArrayEquals(viaShorts, decoded)
  }
}
