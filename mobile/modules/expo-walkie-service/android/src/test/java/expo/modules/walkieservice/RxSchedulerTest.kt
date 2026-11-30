package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RxSchedulerTest {
  @Test fun firstMessageStartsImmediately() {
    val s = RxScheduler<String>()
    assertEquals("m1", s.offer("m1", "m1"))
    assertEquals("m1", s.active)
  }

  @Test fun secondMessageWaitsInsteadOfCuttingOffTheFirst() {
    val s = RxScheduler<String>()
    s.offer("m1", "m1")
    assertNull(s.offer("m2", "m2"))
    assertEquals("m1", s.active)
    assertEquals("m2", s.finish("m1"))
    assertEquals("m2", s.active)
    assertNull(s.finish("m2"))
    assertNull(s.active)
  }

  @Test fun duplicateWakeForTheActiveOrQueuedMessageIsDropped() {
    val s = RxScheduler<String>()
    s.offer("m1", "m1")
    s.offer("m2", "m2")
    assertNull(s.offer("m1", "m1"))
    assertNull(s.offer("m2", "m2"))
    assertEquals("m2", s.finish("m1"))
    assertNull(s.finish("m2")) // m2 was queued only once
  }

  @Test fun lateDuplicateOfAnAlreadyPlayedMessageIsNotReplayed() {
    val s = RxScheduler<String>()
    s.offer("m1", "m1")
    s.finish("m1")
    assertNull(s.offer("m1", "m1"))
    assertNull(s.active)
  }

  @Test fun rememberedIdsAreBounded() {
    val s = RxScheduler<String>(recentCapacity = 2)
    for (id in listOf("a", "b", "c")) { s.offer(id, id); s.finish(id) }
    assertEquals("a", s.offer("a", "a")) // "a" fell out of the 2-entry memory
  }

  @Test fun finishingANonActiveIdChangesNothing() {
    val s = RxScheduler<String>()
    s.offer("m1", "m1")
    s.offer("m2", "m2")
    assertNull(s.finish("zzz"))
    assertEquals("m1", s.active)
  }

  @Test fun isQueuedOnlyForWaitingItems() {
    val s = RxScheduler<String>()
    s.offer("a", "a")
    s.offer("b", "b")
    assertFalse(s.isQueued("a")) // active, not queued
    assertTrue(s.isQueued("b"))
    assertFalse(s.isQueued("zzz"))
    s.finish("a")
    assertFalse(s.isQueued("b")) // now active
  }
}
