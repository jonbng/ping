package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class MissedNotifierTest {
  @Test fun singleMissed() = assertEquals("Missed message from Mia", missedText("Mia", 1))
  @Test fun zeroTreatedAsSingle() = assertEquals("Missed message from Mia", missedText("Mia", 0))
  @Test fun manyMissed() = assertEquals("3 missed messages from Mia", missedText("Mia", 3))

  @Test fun missedLevelNeverLouderThanSoundId() {
    assertEquals(Level.SOUND_ID, missedLevel(Decision(Level.LOUD, "home", emptyList())))
    assertEquals(Level.SOUND_ID, missedLevel(Decision(Level.SOUND_ID, "bt:unconfirmed", emptyList())))
    assertEquals(Level.BUZZ, missedLevel(Decision(Level.BUZZ, "ringer", emptyList())))
    assertEquals(Level.SILENT, missedLevel(Decision(Level.SILENT, "blocker:dnd", emptyList())))
  }

  @Test fun channelIsTheSilentOne() = assertEquals("missed-v2", MissedNotifier.CHANNEL_ID)

  @Test fun decisionRecordIsMarkedMissed() {
    val j = missedDecisionJson("mia", 123L, null, Decision(Level.BUZZ, "ringer", emptyList()), 7)
    assertEquals("missed", j.getString("kind"))
    assertEquals("mia", j.getString("from"))
    assertEquals("missed:mia:123", j.getString("msgId"))
    assertEquals("BUZZ", j.getString("level"))
  }
}
