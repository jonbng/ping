package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpareSlotTest {
  private class Sock(val id: Int) {
    var closed = false
    var usable = true
  }

  private var made = 0
  private val all = mutableListOf<Sock>()
  private fun slot() = SpareSlot(
    factory = { Sock(++made).also { all += it } },
    usable = { it.usable && !it.closed },
    close = { it.closed = true },
  )

  @Test fun foregroundCreatesOneSpare() {
    val s = slot()
    s.setForeground(true)
    s.setForeground(true)
    assertEquals(1, made)
  }

  @Test fun nothingCreatedInBackground() {
    val s = slot()
    assertNull(s.take())
    assertEquals(0, made)
  }

  @Test fun takeRefillsWhileForeground() {
    val s = slot()
    s.setForeground(true)
    val first = s.take()
    assertEquals(1, first!!.id)
    assertEquals(2, made) // refilled
    assertFalse(first.closed)
  }

  @Test fun backgroundClosesOnlyTheSpare() {
    val s = slot()
    s.setForeground(true)
    val inUse = s.take()!!
    s.setForeground(false)
    assertFalse(inUse.closed)
    assertTrue(all.last().closed)
    assertNull(s.take())
  }

  @Test fun unusableSpareIsClosedAndNotReturned() {
    val s = slot()
    s.setForeground(true)
    all.last().usable = false
    assertNull(s.take())
    assertTrue(all[0].closed)
    assertEquals(2, made) // replaced, ready for the next press
  }

  @Test fun networkChangeReplacesSpare() {
    val s = slot()
    s.setForeground(true)
    s.replace()
    assertTrue(all[0].closed)
    assertEquals(2, made)
    assertNotNull(s.take())
  }

  @Test fun ensureKeepsUsableSpare() {
    val s = slot()
    s.setForeground(true)
    s.ensure()
    assertEquals(1, made)
  }

  @Test fun ensureRebuildsMissingOrDeadSpare() {
    val s = SpareSlot(factory = { Sock(++made).also { all += it } }, usable = { it.usable && !it.closed }, close = { it.closed = true }, refillOnTake = false)
    s.setForeground(true)
    s.take()
    s.ensure() // missing after take
    assertEquals(2, made)
    all.last().usable = false
    s.ensure() // dead
    assertEquals(3, made)
    assertTrue(all[1].closed)
  }

  @Test fun ensureDoesNothingInBackground() {
    val s = slot()
    s.ensure()
    assertEquals(0, made)
  }

  @Test fun noRefillOnTakeWhenDisabled() {
    val s = SpareSlot(factory = { Sock(++made) }, usable = { true }, close = { it.closed = true }, refillOnTake = false)
    s.setForeground(true)
    s.take()
    assertEquals(1, made) // the caller refills later with replace()
    s.replace()
    assertEquals(2, made)
  }
}
