package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EarlyCtlTest {
  private fun f(seq: Long) = AudioFrame(seq, seq * 20, ByteArray(4))

  @Test fun holdsFramesAndEndsUntilAdopted() {
    EarlyCtl.clear()
    EarlyCtl.hold(3, f(0))
    EarlyCtl.hold(3, f(1))
    EarlyCtl.end(3, truncated = false)
    EarlyCtl.hold(3, f(2)) // after the end: nothing more accumulates
    val held = EarlyCtl.take(3)!!
    assertEquals(listOf(0L, 1L), held.frames.map { it.seq })
    assertTrue(held.ended)
    assertFalse(held.truncated)
    assertNull(EarlyCtl.take(3)) // taken: gone
  }

  @Test fun takeOfAnUnknownStreamIsNull() {
    EarlyCtl.clear()
    assertNull(EarlyCtl.take(99))
  }

  @Test fun endBeforeAnyFrameStillAdoptsAsEnded() {
    EarlyCtl.clear()
    EarlyCtl.end(7, truncated = true)
    val held = EarlyCtl.take(7)!!
    assertTrue(held.ended)
    assertTrue(held.truncated)
    assertEquals(0, held.frames.size)
  }

  @Test fun aStreamThatNeverGetsAdoptedStopsBuffering() {
    EarlyCtl.clear()
    repeat(EarlyCtl.MAX_FRAMES + 1) { EarlyCtl.hold(1, f(it.toLong())) }
    val held = EarlyCtl.take(1)!!
    assertTrue(held.ended) // past the cap: the spin-up failed; don't pile up
    assertTrue(held.truncated)
    assertEquals(0, held.frames.size)
  }
}
