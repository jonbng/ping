package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class MissedNotifierTest {
  @Test fun singleMissed() = assertEquals("Missed message from Mia", missedText("Mia", 1))
  @Test fun zeroTreatedAsSingle() = assertEquals("Missed message from Mia", missedText("Mia", 0))
  @Test fun manyMissed() = assertEquals("3 missed messages from Mia", missedText("Mia", 3))
}
