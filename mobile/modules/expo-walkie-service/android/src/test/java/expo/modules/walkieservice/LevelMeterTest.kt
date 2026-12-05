package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class LevelMeterTest {
  private fun frame(amp: Int): ByteArray {
    val b = ByteBuffer.allocate(640).order(ByteOrder.LITTLE_ENDIAN)
    repeat(320) { b.putShort(amp.toShort()) }
    return b.array()
  }

  @Test fun silenceIsZero() { assertEquals(0f, Level.rms(ByteArray(640)), 0f) }

  @Test fun constantAmplitudeRms() {
    assertEquals(0.25f, Level.rms(frame(8192)), 1e-4f)
  }

  @Test fun throttlesTo50ms() {
    val out = ArrayList<Pair<Long, Float>>()
    var now = 0L
    val m = LevelMeter(50) { out.add(now to it) }
    for (i in 0 until 10) { now = i * 20L; m.push(frame(8000), now) }
    assertEquals(listOf(0L, 60L, 120L, 180L), out.map { it.first })
    out.zipWithNext().forEach { (a, b) -> assertTrue(b.first - a.first >= 50) }
  }

  @Test fun decaysAfterLoud() {
    val out = ArrayList<Float>()
    val m = LevelMeter(50) { out.add(it) }
    m.push(frame(20000), 0)
    for (i in 1..5) m.push(ByteArray(640), i * 50L)
    assertEquals(6, out.size)
    assertTrue(out[0] > 0.9f)
    out.zipWithNext().forEach { (a, b) -> assertTrue(b < a) }
    assertTrue(out.last() > 0f)
  }

  @Test fun clampsToOne() {
    var v = 0f
    LevelMeter(50) { v = it }.push(frame(32767), 0)
    assertEquals(1f, v, 0f)
  }
}
