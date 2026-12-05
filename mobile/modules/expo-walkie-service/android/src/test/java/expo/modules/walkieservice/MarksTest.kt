package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class MarksTest {
  @Test fun marksAreRelativeToTheFirstMark() {
    val times = ArrayDeque(listOf(100L, 130L, 350L))
    val m = Marks("m1", "receiver") { times.removeFirst() }
    m.mark("woken"); m.mark("rxConnected"); m.mark("firstAudioOut")
    assertEquals(mapOf("woken" to 0L, "rxConnected" to 30L, "firstAudioOut" to 250L), m.toMap())
  }

  @Test fun firstMarkWinsForRepeatedNames() {
    val times = ArrayDeque(listOf(10L, 20L, 30L))
    val m = Marks("m1", "sender") { times.removeFirst() }
    m.mark("press"); m.mark("mic"); m.mark("mic")
    assertEquals(mapOf("press" to 0L, "mic" to 10L), m.toMap())
  }

  @Test fun markAtUsesAGivenTimestamp() {
    val m = Marks("m1", "receiver") { 130L }
    m.markAt("woken", 100L) // e.g. recorded in the FCM handler before the service existed
    m.mark("rxConnected")
    assertEquals(mapOf("woken" to 0L, "rxConnected" to 30L), m.toMap())
  }

  @Test fun setValueStoresRawValues() {
    val m = Marks("m1", "receiver") { 5L }
    m.mark("woken")
    m.set("firstWordSeq0Played", 1)
    assertEquals(1L, m.toMap()["firstWordSeq0Played"])
  }
}
