package expo.modules.walkieservice

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class KnockTest {
  private val ids = listOf("mia", "jonathan", "u_123", "", "a", "7f3c9e2a-0000-4b1e-9a77-1c2d3e4f5a6b")

  @Test fun pitchIsStableAndInRange() {
    for (id in ids) {
      val p = knockPitchHz(id)
      assertEquals(p, knockPitchHz(id))
      assertTrue("$id -> $p", p in 440..880)
    }
    assertTrue(ids.map(::knockPitchHz).toSet().size > 1)
  }

  @Test fun buzzPatternIsStableAndShort() {
    for (id in ids) {
      val p = buzzPattern(id)
      assertArrayEquals(p, buzzPattern(id))
      // Waveform timings: off, on, off, on, ... starting with a 0 ms delay.
      assertEquals(0L, p[0])
      val pulses = p.filterIndexed { i, _ -> i % 2 == 1 }
      assertTrue("$id pulses ${pulses.size}", pulses.size in 2..4)
      assertTrue(pulses.all { it in 40L..120L })
      assertTrue("$id total ${p.sum()}", p.sum() < 600)
    }
  }

  @Test fun throttleIs60s() {
    assertTrue(shouldKnock(60_000, 0))
    assertTrue(shouldKnock(100_000, 40_000))
    assertFalse(shouldKnock(99_999, 40_000))
    assertFalse(shouldKnock(40_000, 40_000))
  }

  @Test fun heldTextSingularAndPlural() {
    assertEquals("Mia is talking · tap to listen", heldText("Mia", 1))
    assertEquals("Mia is talking · tap to listen", heldText("Mia", 0))
    assertEquals("3 messages from Mia", heldText("Mia", 3))
  }

  @Test fun heldLinkReplaysLatest() {
    assertEquals("talkie://friend/mia?replay=latest", heldLink("mia"))
  }

  @Test fun knockPcmIs250msQuietAndFaded() {
    val pcm = knockPcm(660)
    assertEquals(16_000 * 250 / 1000, pcm.size)
    val peak = pcm.maxOf { abs(it.toInt()) }
    assertTrue("peak $peak", peak in 1 until Short.MAX_VALUE.toInt())
    assertTrue(abs(pcm.first().toInt()) < 200)
    assertTrue(abs(pcm.last().toInt()) < 200)
    assertEquals(8_000 * 250 / 1000, knockPcm(660, sampleRate = 8_000).size)
  }

  @Test fun wavHeaderParsesPcm16Mono() {
    val samples = shortArrayOf(1, -2, 300, -400)
    val wav = pcm16Wav(samples, 16_000)
    assertArrayEquals(samples, parsePcm16MonoWav(wav, 16_000))
    // Wrong rate or junk is rejected.
    assertEquals(null, parsePcm16MonoWav(wav, 8_000))
    assertEquals(null, parsePcm16MonoWav(ByteArray(10), 16_000))
  }

  /** A WAV with the given chunks, each `id to body`, and an optional length override per chunk. */
  private fun wav(vararg chunks: Triple<String, ByteArray, Int?>): ByteArray {
    val body = java.io.ByteArrayOutputStream()
    for ((id, data, len) in chunks) {
      body.write(id.toByteArray())
      body.write(java.nio.ByteBuffer.allocate(4).order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(len ?: data.size).array())
      body.write(data)
    }
    val b = body.toByteArray()
    val head = java.nio.ByteBuffer.allocate(12).order(java.nio.ByteOrder.LITTLE_ENDIAN)
      .put("RIFF".toByteArray()).putInt(4 + b.size).put("WAVE".toByteArray()).array()
    return head + b
  }
  private val fmt16k = pcm16Wav(ShortArray(0), 16_000).copyOfRange(20, 36)
  private fun pcmBytes(vararg s: Short) = pcm16Wav(shortArrayOf(*s), 16_000).copyOfRange(44, 44 + s.size * 2)

  @Test fun soundIdRejectsOversize() {
    val big = pcm16Wav(ShortArray(MAX_SOUND_ID_BYTES / 2) { 1000 }, 16_000)
    assertEquals(null, loadSoundId(big, 16_000))
  }

  @Test fun soundIdTruncatesToOneSecond() {
    val pcm = loadSoundId(pcm16Wav(ShortArray(24_000) { 1000 }, 16_000), 16_000)!!
    assertEquals(16_000, pcm.size)
  }

  @Test fun soundIdRejectsOddAndNegativeChunkLengths() {
    assertEquals(null, parsePcm16MonoWav(wav(Triple("fmt ", fmt16k, null), Triple("data", pcmBytes(5, 6) + byteArrayOf(7), null)), 16_000))
    assertEquals(null, parsePcm16MonoWav(wav(Triple("fmt ", fmt16k, null), Triple("data", pcmBytes(5, 6), -4)), 16_000))
    assertEquals(null, parsePcm16MonoWav(wav(Triple("fmt ", fmt16k, -1), Triple("data", pcmBytes(5, 6), null)), 16_000))
    assertEquals(null, parsePcm16MonoWav(wav(Triple("fmt ", fmt16k, null), Triple("data", pcmBytes(5, 6), Int.MAX_VALUE)), 16_000))
  }

  @Test fun soundIdRejectsTruncatedData() {
    assertEquals(null, parsePcm16MonoWav(wav(Triple("fmt ", fmt16k, null), Triple("data", pcmBytes(5, 6), 8)), 16_000))
  }

  @Test fun soundIdRejectsDataBeforeFmt() {
    assertEquals(null, parsePcm16MonoWav(wav(Triple("data", pcmBytes(5, 6), null), Triple("fmt ", fmt16k, null)), 16_000))
  }

  @Test fun soundIdSkipsUnknownChunks() {
    val ok = wav(Triple("fmt ", fmt16k, null), Triple("LIST", byteArrayOf(1, 2, 3), null), Triple("data", pcmBytes(5, 6), null))
    // The odd LIST chunk is followed by a pad byte in a real file; this one has none, so data is misaligned.
    assertEquals(null, parsePcm16MonoWav(ok, 16_000))
    val padded = wav(Triple("fmt ", fmt16k, null), Triple("LIST", byteArrayOf(1, 2, 3, 0), 3), Triple("data", pcmBytes(5, 6), null))
    assertArrayEquals(shortArrayOf(5, 6), parsePcm16MonoWav(padded, 16_000))
  }

  @Test fun soundIdRejectsSilence() {
    assertEquals(null, loadSoundId(pcm16Wav(ShortArray(8_000), 16_000), 16_000))
  }

  @Test fun soundIdPeakCappedAtHalfScale() {
    val loud = ShortArray(8_000) { i -> if (i % 2 == 0) Short.MAX_VALUE else Short.MIN_VALUE }
    val pcm = loadSoundId(pcm16Wav(loud, 16_000), 16_000)!!
    val peak = pcm.maxOf { abs(it.toInt()) }
    assertTrue("peak $peak", peak <= Short.MAX_VALUE / 2)
    assertTrue("peak $peak", peak >= Short.MAX_VALUE / 2 - 2)
    // Quiet sounds aren't boosted.
    val quiet = loadSoundId(pcm16Wav(ShortArray(8_000) { 1000 }, 16_000), 16_000)!!
    assertEquals(1000, quiet.maxOf { abs(it.toInt()) })
  }
}
