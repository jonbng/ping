package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OverrideTileTest {
  private val now = 10_000_000L

  @Test fun cyclesAutoLoudQuietAuto() {
    val loud = nextTileOverride(null, now)
    assertEquals(Override.LoudOk(now + TILE_OVERRIDE_MS), loud)
    val quiet = nextTileOverride(loud, now)
    assertEquals(Override.Quiet(now + TILE_OVERRIDE_MS), quiet)
    assertNull(nextTileOverride(quiet, now))
    assertNull(nextTileOverride(Override.QuietUntilHome, now))
  }

  @Test fun anExpiredOverrideIsAuto() {
    assertNull(shownOverride(Override.LoudOk(now), now))
    assertEquals(Override.LoudOk(now + TILE_OVERRIDE_MS), nextTileOverride(Override.Quiet(now - 1), now))
    assertEquals("Talkie: Auto", tileText(Override.Quiet(now - 1), now).first)
  }

  @Test fun showsTheRemainingTime() {
    assertEquals("Talkie: Loud OK" to "1 h 00 min left", tileText(Override.LoudOk(now + TILE_OVERRIDE_MS), now))
    assertEquals("Talkie: Quiet" to "12 min left", tileText(Override.Quiet(now + 11 * 60_000 + 1), now))
    assertEquals("1 min left", tileText(Override.Quiet(now + 1), now).second)
    assertEquals("Talkie: Quiet" to "Until you're home", tileText(Override.QuietUntilHome, now))
  }
}
