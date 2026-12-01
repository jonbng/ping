package expo.modules.walkieservice

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RxRulesTest {
  @Test fun routeChangeStopsPlayback() {
    assertFalse(routeChangeStops(Route.SPEAKER, Route.SPEAKER))
    assertFalse(routeChangeStops(Route.BT_HEADPHONES, Route.BT_HEADPHONES))
    assertTrue(routeChangeStops(Route.WIRED, Route.SPEAKER))
    assertTrue(routeChangeStops(Route.BT_HEADPHONES, Route.BT_SPEAKER))
    assertTrue(routeChangeStops(Route.BT_HEADPHONES, Route.WIRED))
    // Anything → headphones also stops: simpler, and safe.
    assertTrue(routeChangeStops(Route.SPEAKER, Route.BT_HEADPHONES))
    assertTrue(routeChangeStops(Route.BT_CAR, Route.WIRED))
  }

  @Test fun becomingNoisyStopsUnlessOnTheSpeaker() {
    assertFalse(noisyStops(Route.SPEAKER))
    assertTrue(noisyStops(Route.WIRED))
    assertTrue(noisyStops(Route.BT_HEADPHONES))
    assertTrue(noisyStops(Route.BT_CAR))
  }

  @Test fun quietUntilHomeClearsOnceHome() {
    assertTrue(clearsQuietUntilHome(Override.QuietUntilHome, atHome = true))
    assertFalse(clearsQuietUntilHome(Override.QuietUntilHome, atHome = null))
    assertFalse(clearsQuietUntilHome(Override.QuietUntilHome, atHome = false))
    assertFalse(clearsQuietUntilHome(Override.Quiet(5), atHome = true))
    assertFalse(clearsQuietUntilHome(Override.LoudOk(5), atHome = true))
    assertFalse(clearsQuietUntilHome(null, atHome = true))
  }

  @Test fun endAckIsPlayedOnlyAfterFirstAudio() {
    assertEquals("played", endAck(firstAudioMarked = true))
    assertEquals("held", endAck(firstAudioMarked = false))
  }

  @Test fun heldOutcomes() {
    assertEquals("held", heldOutcome(null, gaveUp = false))
    assertEquals("held-timeout", heldOutcome(null, gaveUp = true))
    assertEquals("route-changed", heldOutcome("route-changed", gaveUp = false))
    assertEquals("route-changed", heldOutcome("route-changed", gaveUp = true))
  }

  @Test fun outcomeJsonIsOneSmallRecord() {
    val j = outcomeJson("m1", "route-changed", atMs = 77, why = null)
    assertEquals("m1", j.getString("msgId"))
    assertEquals("route-changed", j.getString("outcome"))
    assertEquals(77L, j.getLong("atMs"))
    assertFalse(j.has("why"))
    assertFalse(j.has("level")) // outcome lines are told apart from decision lines by having no level
    assertEquals("no-audio", outcomeJson("m1", "held", 1, why = "no-audio").getString("why"))
  }

  @Test fun minutesArg() {
    assertEquals(60, overrideMinutes(null))
    assertEquals(5, overrideMinutes(5.0))
    assertEquals(1440, overrideMinutes(1440.0))
    assertNull(overrideMinutes(2.5))
    assertNull(overrideMinutes(0.0))
    assertNull(overrideMinutes(1441.0))
    assertNull(overrideMinutes(Double.NaN))
    assertNull(overrideMinutes(Double.POSITIVE_INFINITY))
  }

  @Suppress("unused") private val keepJson = JSONObject()
}
