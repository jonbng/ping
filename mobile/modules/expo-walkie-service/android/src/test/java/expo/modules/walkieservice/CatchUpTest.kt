package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class CatchUpTest {
  @Test fun speedsUpAboveThreshold() {
    assertEquals(1.1f, CatchUp().speedFor(300), 0f)
  }

  @Test fun holdsWhileDraining() {
    val c = CatchUp()
    c.speedFor(300)
    assertEquals(1.1f, c.speedFor(150), 0f)
  }

  @Test fun stopsBelowLowWater() {
    val c = CatchUp()
    c.speedFor(300)
    c.speedFor(150)
    assertEquals(1.0f, c.speedFor(50), 0f)
  }

  @Test fun staysNormalBetweenThresholdsWhenNotSpeeding() {
    assertEquals(1.0f, CatchUp().speedFor(150), 0f)
  }
}
