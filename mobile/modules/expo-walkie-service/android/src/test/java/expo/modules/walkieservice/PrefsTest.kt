package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PrefsTest {
  @Test fun configSurvivesANewInstance_coldProcess() {
    val store = InMemoryKeyValueStore()
    val cfg = WalkieConfig("wss://relay.example", "B", "dev", "Bob")
    Prefs(store).config = cfg
    // A fresh Prefs over the same backing store = what a cold FCM-woken process sees.
    assertEquals(cfg, Prefs(store).config)
  }

  @Test fun tokenSurvivesANewInstance() {
    val store = InMemoryKeyValueStore()
    val cfg = WalkieConfig("wss://relay.example", "u1", "dev", "Mia", "tok")
    Prefs(store).config = cfg
    assertEquals("tok", Prefs(store).config?.token)
  }

  @Test fun nullWhenNothingSaved() {
    assertNull(Prefs(InMemoryKeyValueStore()).config)
  }

  @Test fun warmModeDefaultsOffAndPersists() {
    val store = InMemoryKeyValueStore()
    assertFalse(Prefs(store).warmMode)
    Prefs(store).warmMode = true
    assertTrue(Prefs(store).warmMode)
  }

  @Test fun micSourceDefaultsToVoiceAndPersists() {
    val store = InMemoryKeyValueStore()
    assertEquals("voice", Prefs(store).micSource)
    Prefs(store).micSource = "mic"
    assertEquals("mic", Prefs(store).micSource)
  }

  @Test fun loudnessDefaultsToLoudPersistsAndToleratesJunk() {
    val store = InMemoryKeyValueStore()
    assertEquals(Loudness.LOUD, Prefs(store).loudness)
    Prefs(store).loudness = Loudness.MAX
    assertEquals(Loudness.MAX, Prefs(store).loudness)
    Prefs(store).loudness = Loudness.QUIET
    assertEquals(Loudness.QUIET, Prefs(store).loudness)
    store.putString("loudness", "deafening")
    assertEquals(Loudness.LOUD, Prefs(store).loudness)
  }

  @Test fun alwaysLoudDefaultsOnAndPersists() {
    val store = InMemoryKeyValueStore()
    assertTrue(Prefs(store).alwaysLoud)
    Prefs(store).alwaysLoud = false
    assertFalse(Prefs(store).alwaysLoud)
    Prefs(store).alwaysLoud = true
    assertTrue(Prefs(store).alwaysLoud)
  }

  // --- Playback safety settings (Task 2). Each read goes through a fresh Prefs = cold process. ---

  @Test fun sleepDefaultsAndRoundTrips() {
    val store = InMemoryKeyValueStore()
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
    val s = SleepWindows(Window(22 * 60, 6 * 60 + 15), Window(0, 9 * 60))
    Prefs(store).sleep = s
    assertEquals(s, Prefs(store).sleep)
  }

  @Test fun sleepRejectsInvalidWindows() {
    val store = InMemoryKeyValueStore()
    val ok = Window(23 * 60, 7 * 60)
    for (bad in listOf(Window(-1, 60), Window(60, 1440), Window(1440, 60), Window(60, -5), Window(120, 120))) {
      assertThrows(IllegalArgumentException::class.java) { Prefs(store).sleep = SleepWindows(bad, ok) }
      assertThrows(IllegalArgumentException::class.java) { Prefs(store).sleep = SleepWindows(ok, bad) }
    }
    // Nothing was written by the rejected sets.
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
    // Boundaries are valid.
    val edge = SleepWindows(Window(0, 1439), Window(1439, 0))
    Prefs(store).sleep = edge
    assertEquals(edge, Prefs(store).sleep)
  }

  @Test fun boldDefaultsOffAndPersists() {
    val store = InMemoryKeyValueStore()
    assertFalse(Prefs(store).bold)
    Prefs(store).bold = true
    assertTrue(Prefs(store).bold)
    Prefs(store).bold = false
    assertFalse(Prefs(store).bold)
  }

  @Test fun homeRoundTripsWithBssids() {
    val store = InMemoryKeyValueStore()
    assertNull(Prefs(store).home)
    val h = Home(55.6761, 12.5683, 100f, setOf("aa:bb:cc:dd:ee:ff", "11:22:33:44:55:66"))
    Prefs(store).home = h
    assertEquals(h, Prefs(store).home)
    Prefs(store).home = Home(1.0, 2.0, 50f, emptySet())
    assertEquals(Home(1.0, 2.0, 50f, emptySet()), Prefs(store).home)
    Prefs(store).home = null
    assertNull(Prefs(store).home)
  }

  @Test fun geofenceStateIsWrittenAtomically() {
    val store = InMemoryKeyValueStore()
    assertEquals(GeofenceState(null, 0L), Prefs(store).atHomeGeofenceState)
    Prefs(store).setAtHomeGeofence(true, 1_700_000_000_000L)
    assertEquals(GeofenceState(true, 1_700_000_000_000L), Prefs(store).atHomeGeofenceState)
    // One key holds both values: a write can't leave the verdict and its time out of step.
    assertEquals(1, store.keys().size)
    Prefs(store).setAtHomeGeofence(false, 1_700_000_000_001L)
    assertEquals(GeofenceState(false, 1_700_000_000_001L), Prefs(store).atHomeGeofenceState)
    Prefs(store).setAtHomeGeofence(null, 7L)
    assertEquals(GeofenceState(null, 7L), Prefs(store).atHomeGeofenceState)
    val key = store.keys().single()
    for (garbage in listOf("{not json", "{}", """{"atHome":true}""", """{"atMs":"x","atHome":true}""", "1")) {
      store.putString(key, garbage)
      assertEquals(GeofenceState(null, 0L), Prefs(store).atHomeGeofenceState)
    }
  }

  @Test fun bssidCaseInsensitive() {
    val store = InMemoryKeyValueStore()
    Prefs(store).home = Home(1.0, 2.0, 100f, setOf("AA:BB:CC:DD:EE:FF", "aa:bb:cc:dd:ee:ff"))
    assertEquals(setOf("aa:bb:cc:dd:ee:ff"), Prefs(store).home?.bssids)
    Prefs(store).nightBssidSeen("AA:BB:CC:DD:EE:FF", "2026-11-28")
    Prefs(store).nightBssidSeen("aa:bb:cc:dd:ee:ff", "2026-11-29")
    assertEquals(2, Prefs(store).nightsSeen("Aa:Bb:Cc:Dd:Ee:Ff"))
  }

  @Test fun invalidHomeReadsAsNull() {
    val store = InMemoryKeyValueStore()
    for (bad in listOf(
      Home(Double.NaN, 2.0, 100f, emptySet()),
      Home(1.0, Double.POSITIVE_INFINITY, 100f, emptySet()),
      Home(91.0, 2.0, 100f, emptySet()),
      Home(1.0, -181.0, 100f, emptySet()),
      Home(1.0, 2.0, 0f, emptySet()),
      Home(1.0, 2.0, Float.NaN, emptySet()),
    )) {
      Prefs(store).home = bad // must not throw
      assertNull(Prefs(store).home)
    }
    assertTrue(store.keys().isEmpty())
    // A valid home, then an invalid set: the valid one stays.
    val ok = Home(-90.0, 180.0, 1f, setOf("x"))
    Prefs(store).home = ok
    Prefs(store).home = Home(Double.NaN, 0.0, 100f, emptySet())
    assertEquals(ok, Prefs(store).home)
    // Out-of-range values written by hand read as null.
    val key = store.keys().single()
    store.putString(key, """{"lat":95,"lon":2,"radiusM":100,"bssids":[]}""")
    assertNull(Prefs(store).home)
    store.putString(key, """{"lat":1,"lon":2,"radiusM":-5,"bssids":[]}""")
    assertNull(Prefs(store).home)
  }

  @Test fun btKindPerAddress() {
    val store = InMemoryKeyValueStore()
    assertNull(Prefs(store).btKind("AA:AA:AA:AA:AA:AA"))
    Prefs(store).setBtKind("AA:AA:AA:AA:AA:AA", BtKind.HEADPHONES)
    Prefs(store).setBtKind("BB:BB:BB:BB:BB:BB", BtKind.CAR)
    Prefs(store).setBtKind("CC:CC:CC:CC:CC:CC", BtKind.SPEAKER)
    val p = Prefs(store)
    assertEquals(BtKind.HEADPHONES, p.btKind("AA:AA:AA:AA:AA:AA"))
    assertEquals(BtKind.CAR, p.btKind("BB:BB:BB:BB:BB:BB"))
    assertEquals(BtKind.SPEAKER, p.btKind("CC:CC:CC:CC:CC:CC"))
    assertNull(p.btKind("DD:DD:DD:DD:DD:DD"))
    Prefs(store).setBtKind("AA:AA:AA:AA:AA:AA", BtKind.SPEAKER)
    assertEquals(BtKind.SPEAKER, Prefs(store).btKind("AA:AA:AA:AA:AA:AA"))
  }

  @Test fun overrideRoundTripsAllThreeKinds() {
    val store = InMemoryKeyValueStore()
    assertNull(Prefs(store).override)
    for (o in listOf(Override.LoudOk(1_700_000_000_000L), Override.Quiet(1_700_000_000_000L), Override.QuietUntilHome)) {
      Prefs(store).override = o
      assertEquals(o, Prefs(store).override)
    }
    Prefs(store).override = null
    assertNull(Prefs(store).override)
  }

  @Test fun lastKnockAndHeldCountPerFriend() {
    val store = InMemoryKeyValueStore()
    assertEquals(0L, Prefs(store).lastKnockMs("mia"))
    assertEquals(0, Prefs(store).heldCount("mia"))
    Prefs(store).setLastKnockMs("mia", 42L)
    Prefs(store).setHeldCount("mia", 3)
    assertEquals(42L, Prefs(store).lastKnockMs("mia"))
    assertEquals(3, Prefs(store).heldCount("mia"))
    assertEquals(0L, Prefs(store).lastKnockMs("bob"))
    assertEquals(0, Prefs(store).heldCount("bob"))
    val before = store.keys()
    Prefs(store).setHeldCount("mia", 0)
    assertEquals(0, Prefs(store).heldCount("mia"))
    // Zero removes the key rather than storing "0".
    assertEquals(1, (before - store.keys()).size)
    assertTrue(store.keys().none { it.contains("heldCount") })
  }

  @Test fun safetyOnboardedDefaultsOffAndPersists() {
    val store = InMemoryKeyValueStore()
    assertFalse(Prefs(store).safetyOnboarded)
    Prefs(store).safetyOnboarded = true
    assertTrue(Prefs(store).safetyOnboarded)
  }

  @Test fun nightsSeenCountsDistinctNights() {
    val store = InMemoryKeyValueStore()
    assertEquals(0, Prefs(store).nightsSeen("aa"))
    Prefs(store).nightBssidSeen("aa", "2026-11-28")
    Prefs(store).nightBssidSeen("aa", "2026-11-28")
    assertEquals(1, Prefs(store).nightsSeen("aa"))
    Prefs(store).nightBssidSeen("aa", "2026-11-29")
    Prefs(store).nightBssidSeen("aa", "2026-11-30")
    assertEquals(3, Prefs(store).nightsSeen("aa"))
    assertEquals(0, Prefs(store).nightsSeen("bb"))
  }

  @Test fun nightsSeenKeepsTheLastSeven() {
    val store = InMemoryKeyValueStore()
    for (d in 1..10) Prefs(store).nightBssidSeen("aa", "2026-11-%02d".format(d))
    assertEquals(7, Prefs(store).nightsSeen("aa"))
    // The newest seven are kept, oldest first.
    assertEquals((4..10).map { "2026-11-%02d".format(it) }, Prefs(store).nights("aa"))
    // An old night that was dropped counts again as new (newest), still capped at 7.
    Prefs(store).nightBssidSeen("aa", "2026-11-01")
    assertEquals(7, Prefs(store).nightsSeen("aa"))
    assertEquals((5..10).map { "2026-11-%02d".format(it) } + "2026-11-01", Prefs(store).nights("aa"))
  }

  @Test fun corruptStoredValuesFallBackToDefaults() {
    val store = InMemoryKeyValueStore()
    // Write valid values first so we learn the real keys, then corrupt every one of them.
    val p = Prefs(store)
    p.sleep = SleepWindows(Window(60, 120), Window(60, 120))
    p.bold = true
    p.home = Home(1.0, 2.0, 100f, setOf("x"))
    p.setAtHomeGeofence(true, 5L)
    p.setBtKind("AA", BtKind.CAR)
    p.override = Override.LoudOk(1L)
    p.setLastKnockMs("mia", 5L)
    p.setHeldCount("mia", 2)
    p.safetyOnboarded = true
    p.nightBssidSeen("aa", "n1")
    for (garbage in listOf("{not json", "[]", "{}", "true", "12abc", "\"str\"", "null", "")) {
      for (k in store.keys()) store.putString(k, garbage)
      val q = Prefs(store)
      assertEquals(SleepWindows.DEFAULT, q.sleep)
      assertFalse(q.bold)
      assertNull(q.home)
      assertEquals(GeofenceState(null, 0L), q.atHomeGeofenceState)
      assertNull(q.btKind("AA"))
      assertNull(q.override)
      assertEquals(0L, q.lastKnockMs("mia"))
      assertEquals(0, q.heldCount("mia"))
      assertFalse(q.safetyOnboarded)
      assertEquals(0, q.nightsSeen("aa"))
      // Writing over corrupt data recovers.
      q.nightBssidSeen("aa", "n2")
      assertEquals(1, Prefs(store).nightsSeen("aa"))
    }
  }

  @Test fun storedSleepWithInvalidWindowReadsAsDefault() {
    val store = InMemoryKeyValueStore()
    Prefs(store).sleep = SleepWindows(Window(60, 120), Window(60, 120))
    val key = store.keys().single()
    store.putString(key, """{"weeknight":{"startMin":60,"endMin":60},"weekend":{"startMin":60,"endMin":120}}""")
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
    store.putString(key, """{"weeknight":{"startMin":60,"endMin":2000},"weekend":{"startMin":60,"endMin":120}}""")
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
    // The weekend window is validated too.
    store.putString(key, """{"weeknight":{"startMin":60,"endMin":120},"weekend":{"startMin":600,"endMin":600}}""")
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
    store.putString(key, """{"weeknight":{"startMin":60,"endMin":120},"weekend":{"startMin":-1,"endMin":120}}""")
    assertEquals(SleepWindows.DEFAULT, Prefs(store).sleep)
  }

  @Test fun overrideWithUnknownKindReadsAsNull() {
    val store = InMemoryKeyValueStore()
    Prefs(store).override = Override.Quiet(9L)
    val key = store.keys().single()
    store.putString(key, """{"kind":"party","untilMs":9}""")
    assertNull(Prefs(store).override)
    store.putString(key, """{"kind":"loudOk"}""")
    assertNull(Prefs(store).override)
  }

  @Test fun clearOverrideIfIsACompareAndSet() {
    val p = Prefs(InMemoryKeyValueStore())
    p.override = Override.QuietUntilHome
    assertFalse(p.clearOverrideIf { it is Override.LoudOk })
    assertEquals(Override.QuietUntilHome, p.override)
    assertTrue(p.clearOverrideIf { it is Override.QuietUntilHome })
    assertEquals(null, p.override)
    assertFalse(p.clearOverrideIf { it is Override.QuietUntilHome })
  }

  @Test fun updateOverrideReadsAndWritesTogether() {
    val p = Prefs(InMemoryKeyValueStore())
    assertEquals(Override.LoudOk(5), p.updateOverride { if (it == null) Override.LoudOk(5) else null })
    assertEquals(Override.LoudOk(5), p.override)
    assertEquals(null, p.updateOverride { if (it == null) Override.LoudOk(5) else null })
  }

  @Test fun friendSoundsRoundTripAndReplace() {
    val store = InMemoryKeyValueStore()
    val bell = """{"v":1,"voice":"bell","motif":"up","pitch":"low"}"""
    val hum = """{"v":1,"voice":"hum","motif":"fall","pitch":"mid"}"""
    Prefs(store).setFriendSounds(mapOf("mia" to bell, "theo" to hum))
    assertEquals(bell, Prefs(store).friendSound("mia"))
    assertEquals(hum, Prefs(store).friendSound("theo"))
    // Replacing the map forgets friends that aren't in it.
    Prefs(store).setFriendSounds(mapOf("theo" to bell))
    assertEquals(null, Prefs(store).friendSound("mia"))
    assertEquals(bell, Prefs(store).friendSound("theo"))
    assertEquals(null, Prefs(InMemoryKeyValueStore()).friendSound("theo"))
  }

  @Test fun arriveSoundTimeRoundTrips() {
    val store = InMemoryKeyValueStore()
    assertEquals(0L, Prefs(store).lastArriveSoundMs("mia"))
    Prefs(store).setLastArriveSoundMs("mia", 1234L)
    assertEquals(1234L, Prefs(store).lastArriveSoundMs("mia"))
  }
}
