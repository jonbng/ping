package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
}
