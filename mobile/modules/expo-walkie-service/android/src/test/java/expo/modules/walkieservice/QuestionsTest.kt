package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDateTime

class QuestionsTest {
  private val s = SleepWindows.DEFAULT // weeknights 23:30–07:30, weekends 01:00–10:00
  private fun t(day: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 12, day, h, m) // 2026-12-01 is a Tuesday

  @Test fun nightKeyAfterMidnightIsPreviousDay() {
    assertEquals("2026-11-30", nightKey(t(1, 0, 30), s))  // Tue 00:30 → Monday night
    assertEquals("2026-11-30", nightKey(LocalDateTime.of(2026, 11, 30, 23, 45), s)) // Mon 23:45
    assertEquals("2026-12-04", nightKey(t(5, 2), s))      // Sat 02:00 in the 01:00–10:00 window → Friday night
    assertEquals("2026-12-05", nightKey(t(6, 9), s))      // Sun 09:00 → Saturday night
    // Outside any window: before noon belongs to the night before.
    assertEquals("2026-11-30", nightKey(t(1, 11), s))
    assertEquals("2026-12-01", nightKey(t(1, 15), s))
  }

  @Test fun nightCheckIsAnHourAfterSleepStarts() {
    assertEquals(t(2, 0, 30), nextNightCheck(t(1, 12), s))      // Tue noon → Wed 00:30
    assertEquals(t(2, 0, 30), nextNightCheck(t(1, 23, 45), s))  // inside, before the check
    assertEquals(t(3, 0, 30), nextNightCheck(t(2, 0, 30), s))   // exactly at it → the next night
    assertEquals(t(5, 2), nextNightCheck(t(4, 12), s))          // Fri noon → Sat 02:00 (weekend 01:00 + 60)
  }

  @Test fun askHomeAfterTwoNightsUnlessDeclinedOrKnown() {
    val h = Home(1.0, 2.0, 100f, emptySet())
    assertFalse(shouldAskHome(null, 1, declined = false))
    assertTrue(shouldAskHome(null, 2, declined = false))
    assertFalse(shouldAskHome(null, 3, declined = true))
    assertFalse(shouldAskHome(h, 3, declined = false))
  }

  @Test fun markingHomeNearbyKeepsTheOldBssids() {
    val old = Home(55.6761, 12.5683, 100f, setOf("aa"))
    // ~50 m away: same home, another access point.
    assertEquals(Home(55.6765, 12.5683, 100f, setOf("aa", "bb")), mergeHome(old, 55.6765, 12.5683, setOf("bb")))
    // Another city: a new home.
    assertEquals(Home(56.15, 10.2, 100f, setOf("cc")), mergeHome(old, 56.15, 10.2, setOf("cc")))
    assertEquals(Home(1.0, 2.0, 100f, emptySet()), mergeHome(null, 1.0, 2.0, emptySet()))
  }

  @Test fun btAskedOnceAndHomeDeclinePersist() {
    val store = InMemoryKeyValueStore()
    assertFalse(Prefs(store).btAsked("AA:BB"))
    Prefs(store).markBtAsked("aa:bb")
    assertTrue(Prefs(store).btAsked("AA:BB"))
    assertFalse(Prefs(store).homeDeclined("AA:01"))
    Prefs(store).declineHome("AA:01")
    assertTrue(Prefs(store).homeDeclined("aa:01"))
  }
}
