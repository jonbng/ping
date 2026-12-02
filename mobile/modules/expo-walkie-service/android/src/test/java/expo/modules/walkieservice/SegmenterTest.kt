package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SegmenterTest {
  private fun frame(amp: Int): ByteArray {
    val b = ByteArray(640)
    for (i in 0 until 320) {
      val s = if (i % 2 == 0) amp else -amp
      b[2 * i] = (s and 0xff).toByte()
      b[2 * i + 1] = ((s shr 8) and 0xff).toByte()
    }
    return b
  }
  private val loud = frame(5000)
  private val quiet = frame(10)

  private fun names(a: List<Segmenter.Action>) = a.map {
    when (it) {
      is Segmenter.Action.Start -> "start${it.preRoll.size}"
      is Segmenter.Action.Frame -> "f"
      Segmenter.Action.End -> "end"
    }
  }

  @Test fun rmsOfASquareWaveIsItsAmplitude() {
    assertEquals(5000.0, Segmenter.rms(loud), 0.5)
  }

  @Test fun silenceSendsNothingThenSpeechStartsWithPreRoll() {
    val s = Segmenter(silenceFrames = 3, preRollFrames = 2)
    repeat(5) { assertTrue(s.push(quiet).isEmpty()) }
    assertEquals(listOf("start3"), names(s.push(loud))) // two quiet frames of pre-roll + the loud one
    assertEquals(listOf("f"), names(s.push(loud)))
    assertEquals(listOf("f"), names(s.push(quiet)))
    assertEquals(listOf("f"), names(s.push(quiet)))
    assertEquals(listOf("f", "end"), names(s.push(quiet)))
    assertTrue(s.push(quiet).isEmpty())
  }

  @Test fun aShortPauseDoesNotCut() {
    val s = Segmenter(silenceFrames = 3, startInUtterance = true)
    s.push(quiet); s.push(quiet)
    assertEquals(listOf("f"), names(s.push(loud)))
    assertEquals(listOf("f"), names(s.push(quiet)))
    assertTrue(s.speaking)
  }

  @Test fun longTalkIsCappedAndContinuesInANewUtterance() {
    val s = Segmenter(maxFrames = 3, startInUtterance = true)
    s.push(loud); s.push(loud)
    assertEquals(listOf("f", "end", "start0"), names(s.push(loud)))
    assertTrue(s.speaking)
  }

  @Test fun finishEndsOnlyAnOpenUtterance() {
    val s = Segmenter(startInUtterance = true)
    assertEquals(listOf("end"), names(s.finish()))
    assertTrue(s.finish().isEmpty())
  }
}
