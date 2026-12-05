package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JitterBufferTest {
  private fun f(seq: Long) = AudioFrame(seq, seq * 20, ByteArray(4))

  @Test fun primesAfter150msOfAudio() {
    val jb = JitterBuffer(preRollMs = 150, frameMs = 20)
    (0L until 7L).forEach { jb.push(f(it)) }
    assertFalse(jb.isPrimed())
    jb.push(f(7))
    assertTrue(jb.isPrimed())
  }

  @Test fun popsInSeqOrderAndDropsDuplicates() {
    val jb = JitterBuffer()
    jb.push(f(2)); jb.push(f(0)); jb.push(f(1)); jb.push(f(1))
    assertEquals(0L, jb.pop()!!.seq)
    assertEquals(1L, jb.pop()!!.seq)
    assertEquals(2L, jb.pop()!!.seq)
    assertNull(jb.pop())
  }

  @Test fun shortMessageIsPrimedOnEndAndDrains() {
    val jb = JitterBuffer()
    (0L until 3L).forEach { jb.push(f(it)) }
    assertFalse(jb.isPrimed())
    jb.markEnded()
    assertTrue(jb.isPrimed())
    repeat(3) { jb.pop() }
    assertTrue(jb.isDrained())
    assertEquals(0L, jb.firstPlayedSeq)
  }

  @Test fun waitsForMissingFrameThenSkipsOnceThreeLaterFramesWait() {
    val jb = JitterBuffer()
    jb.push(f(0)); jb.push(f(2)); jb.push(f(3))
    assertEquals(0L, jb.pop()!!.seq)
    assertNull(jb.pop()) // seq 1 missing, only 2 frames queued behind it: keep waiting
    jb.push(f(4))
    assertEquals(2L, jb.pop()!!.seq) // 3 frames queued behind the gap: give up on seq 1
    assertEquals(1, jb.skippedFrames)
  }

  @Test fun skipsGapsImmediatelyAfterEnd() {
    val jb = JitterBuffer()
    jb.push(f(0)); jb.push(f(2))
    jb.pop()
    jb.markEnded()
    assertEquals(2L, jb.pop()!!.seq)
  }

  @Test fun notDrainedUntilEnded() {
    val jb = JitterBuffer()
    jb.push(f(0)); jb.pop()
    assertFalse(jb.isDrained())
    jb.markEnded()
    assertTrue(jb.isDrained())
  }

  @Test fun countsEachDrySpellOnce() {
    val jb = JitterBuffer()
    jb.push(f(0)); jb.pop()
    assertNull(jb.pop()); assertNull(jb.pop()); assertNull(jb.pop())
    jb.push(f(1)); jb.pop()
    assertNull(jb.pop())
    assertEquals(2, jb.underruns)
  }

  @Test fun noUnderrunBeforeFirstFrameOrAfterEnd() {
    val jb = JitterBuffer()
    assertNull(jb.pop()) // nothing played yet: waiting, not an underrun
    jb.push(f(0)); jb.pop()
    jb.markEnded()
    assertNull(jb.pop())
    assertEquals(0, jb.underruns)
  }
}
