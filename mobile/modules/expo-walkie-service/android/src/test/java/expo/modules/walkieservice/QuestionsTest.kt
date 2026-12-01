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

  @Test fun savingHomeAwayDoesNotMarkAtHome() {
    val store = InMemoryKeyValueStore()
    val prefs = Prefs(store)
    prefs.setAtHomeGeofence(true, 5L) // a verdict about the old home
    var registered: Home? = null
    saveHomeInto(prefs, 55.0, 12.0, setOf("aa"), nowMs = 1_000L) { h, done -> registered = h; done(true) }
    assertEquals(Home(55.0, 12.0, 100f, setOf("aa")), prefs.home)
    assertEquals(prefs.home, registered)
    // Only the geofence's initial trigger (or a home BSSID at wake) may say "at home".
    assertEquals(GeofenceState(null, 1_000L), prefs.atHomeGeofenceState)
    assertEquals(null, atHome("bb", prefs.home, prefs.atHomeGeofenceState.atHome, 0L))
    // Registration failed: still unknown.
    saveHomeInto(prefs, 55.0, 12.0, setOf("aa"), nowMs = 2_000L) { _, done -> done(false) }
    assertEquals(GeofenceState(null, 2_000L), prefs.atHomeGeofenceState)
  }

  @Test fun poorFixIsRejected() {
    assertTrue(isUsableFix(hasAccuracy = true, accuracyM = 12f))
    assertTrue(isUsableFix(hasAccuracy = true, accuracyM = 50f))
    assertFalse(isUsableFix(hasAccuracy = true, accuracyM = 50.1f))
    assertFalse(isUsableFix(hasAccuracy = true, accuracyM = 900f))
    assertFalse(isUsableFix(hasAccuracy = false, accuracyM = 0f))
  }

  @Test fun geofenceErrorsMeanUnknown() {
    val enter = com.google.android.gms.location.Geofence.GEOFENCE_TRANSITION_ENTER
    val exit = com.google.android.gms.location.Geofence.GEOFENCE_TRANSITION_EXIT
    assertEquals(true, geofenceAtHome(hasError = false, transition = enter))
    assertEquals(false, geofenceAtHome(hasError = false, transition = exit))
    assertEquals(null, geofenceAtHome(hasError = true, transition = enter))
    assertEquals(null, geofenceAtHome(hasError = false, transition = -1))
  }

  @Test fun btAskedOnlyWhenTheQuestionWasPosted() {
    val prefs = Prefs(InMemoryKeyValueStore())
    assertFalse(askBtOnce(prefs, "aa:bb") { false })
    assertFalse(prefs.btAsked("AA:BB"))
    assertTrue(askBtOnce(prefs, "aa:bb") { true })
    assertTrue(prefs.btAsked("AA:BB"))
    var posted = false
    assertFalse(askBtOnce(prefs, "aa:bb") { posted = true; true })
    assertFalse(posted)
    prefs.setBtKind("CC", BtKind.CAR)
    assertFalse(askBtOnce(prefs, "cc") { posted = true; true })
    assertFalse(posted)
  }
}
