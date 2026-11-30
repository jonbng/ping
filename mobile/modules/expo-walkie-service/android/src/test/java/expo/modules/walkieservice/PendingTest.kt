package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.Closeable

class PendingTest {
  private class Res : Closeable {
    var closed = false
    override fun close() { closed = true }
  }

  @Test fun takeReturnsOnce() {
    val p = Pending<Res>(clock = { 0L })
    val r = Res()
    p.put("m1", r)
    assertSame(r, p.take("m1"))
    assertNull(p.take("m1"))
    assertFalse(r.closed)
  }

  @Test fun putRejectsDuplicate() {
    val p = Pending<Res>(clock = { 0L })
    assertTrue(p.put("m1", Res()))
    val second = Res()
    assertFalse(p.put("m1", second))
  }

  @Test fun sweepClosesExpiredEntries() {
    var now = 0L
    val p = Pending<Res>(ttlMs = 30_000, clock = { now })
    val old = Res()
    p.put("old", old)
    now = 20_000
    val fresh = Res()
    p.put("fresh", fresh)
    now = 30_001
    p.sweep()
    assertTrue(old.closed)
    assertNull(p.take("old"))
    assertFalse(fresh.closed)
    assertEquals(fresh, p.take("fresh"))
  }

  @Test fun discardCloses() {
    val p = Pending<Res>(clock = { 0L })
    val r = Res()
    p.put("m1", r)
    p.discard("m1")
    assertTrue(r.closed)
    assertNull(p.take("m1"))
  }

  @Test fun putSchedulesASweepAfterTheTtl() {
    var now = 0L
    val scheduled = mutableListOf<Pair<Long, () -> Unit>>()
    val p = Pending<Res>(ttlMs = 30_000, clock = { now }, schedule = { delay, task -> scheduled += delay to task })
    val r = Res()
    p.put("m1", r)
    assertEquals(1, scheduled.size)
    assertTrue(scheduled[0].first > 30_000)
    now = scheduled[0].first
    scheduled[0].second()
    assertTrue(r.closed) // nobody took it and no further put came: still closed
  }
}
