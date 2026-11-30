package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class TxStartTest {
  @Test fun hasAllProtocolFields() {
    val cfg = WalkieConfig(relayUrl = "wss://r", deviceId = "B", secret = "s", displayName = "")
    val j = TxStart.json(cfg, to = "A", msgId = "m1")
    assertEquals("start", j.getString("type"))
    assertEquals("m1", j.getString("msgId"))
    assertEquals("B", j.getString("from"))
    assertEquals("A", j.getString("to"))
    assertEquals("pcm16/16000", j.getString("codec"))
    assertEquals(true, j.has("clientPressAt"))
    assertEquals("B", j.getString("senderName")) // falls back to the device id
    assertEquals("Mia", TxStart.json(cfg.copy(displayName = "Mia"), "A", "m2").getString("senderName"))
  }
}
