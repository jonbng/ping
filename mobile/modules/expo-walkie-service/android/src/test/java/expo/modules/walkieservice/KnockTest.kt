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
}
