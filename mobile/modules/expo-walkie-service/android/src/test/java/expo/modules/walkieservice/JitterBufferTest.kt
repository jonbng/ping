package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JitterBufferTest {
  private fun f(seq: Long) = AudioFrame(seq, seq * 20, ByteArray(4))

  @Test fun primesAfter150msOfAudio() {
    var now = 0L
    val jb = JitterBuffer(preRollMs = 150, frameMs = 20, clock = { now })
    (0L until 7L).forEach { now = it * 20; jb.push(f(it)) } // arriving at real time: no fast start
    assertFalse(jb.isPrimed())
    now = 140; jb.push(f(7))
    assertTrue(jb.isPrimed())
  }

  @Test fun fastStartOnBurst() {
    val jb = JitterBuffer(clock = { 1_000L })
    jb.push(f(0)); jb.push(f(1))
    assertFalse(jb.isPrimed())
    jb.push(f(2)) // 60 ms of audio arrived in 0 ms: the replay backlog
    assertTrue(jb.isPrimed())
  }

  @Test fun noFastStartAtRealTime() {
    var now = 0L
    val jb = JitterBuffer(clock = { now })
    (0L until 3L).forEach { now = it * 20; jb.push(f(it)) }
    assertFalse(jb.isPrimed())
  }

  @Test fun queuedMsCountsFrames() {
    val jb = JitterBuffer(frameMs = 20)
    jb.push(f(0)); jb.push(f(1)); jb.push(f(2))
    assertEquals(60L, jb.queuedMs())
    jb.pop()
    assertEquals(40L, jb.queuedMs())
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
    (0L until 2L).forEach { jb.push(f(it)) } // below both the pre-roll and the fast-start count
    assertFalse(jb.isPrimed())
    jb.markEnded()
    assertTrue(jb.isPrimed())
    repeat(2) { jb.pop() }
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

  @Test fun isEndedTrueAfterMarkEndedEvenWithFramesQueued() {
    val jb = JitterBuffer()
    jb.push(f(0)); jb.push(f(1))
    assertFalse(jb.isEnded())
    jb.markEnded()
    assertTrue(jb.isEnded())
    assertFalse(jb.isDrained()) // frames still queued: ended, not drained
  }

  @Test fun discardDropsQueuedAndLaterFramesButStillEnds() {
    val jb = JitterBuffer()
    (0L until 10L).forEach { jb.push(f(it)) }
    jb.discard()
    assertEquals(0L, jb.queuedMs())
    (10L until 1_000L).forEach { jb.push(f(it)) } // a held message keeps streaming: nothing accumulates
    assertEquals(0L, jb.queuedMs())
    assertNull(jb.pop())
    assertFalse(jb.isEnded())
    jb.markEnded()
    assertTrue(jb.isEnded())
  }

  @Test fun countsFramesReceivedEvenWhileDiscarding() {
    val jb = JitterBuffer()
    assertEquals(0L, jb.framesReceived())
    jb.push(f(0)); jb.push(f(0)) // a duplicate isn't counted
    assertEquals(1L, jb.framesReceived())
    jb.discard()
    jb.push(f(1)); jb.push(f(2))
    assertEquals(3L, jb.framesReceived())
  }
  private fun loudFrame(seq: Long): AudioFrame {
    val b = ByteArray(640)
    for (i in 0 until 320) { b[2 * i] = 0x88.toByte(); b[2 * i + 1] = 0x13 } // 5000
    return AudioFrame(seq, seq * 20, b)
  }

  @Test fun liveDropsQuietFramesOnlyWhileTooMuchIsQueued() {
    val jb = JitterBuffer(preRollMs = 20, dropSilenceAboveMs = 60)
    // 0..5 quiet, 6 loud, 7 quiet: 8 frames (160 ms) queued.
    (0L until 6L).forEach { jb.push(f(it)) }
    jb.push(loudFrame(6)); jb.push(f(7))
    // Quiet frames are skipped while more than 60 ms stays queued behind them; the loud one always plays.
    assertEquals(4L, jb.pop()!!.seq) // 0..3 dropped (more than 3 frames behind each); 3 behind 4: not more
    assertEquals(4, jb.droppedSilent)
    assertEquals(5L, jb.pop()!!.seq)
    assertEquals(6L, jb.pop()!!.seq)
    assertEquals(7L, jb.pop()!!.seq)
  }

  @Test fun messagesNeverDropFrames() {
    val jb = JitterBuffer()
    (0L until 20L).forEach { jb.push(f(it)) }
    assertEquals(0L, jb.pop()!!.seq)
    assertEquals(0, jb.droppedSilent)
  }
}
