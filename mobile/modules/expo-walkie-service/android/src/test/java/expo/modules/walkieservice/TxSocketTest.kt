package expo.modules.walkieservice

import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class TxSocketTest {
  private class FakeWs(var accept: Boolean = true) : WebSocket {
    val sent = mutableListOf<String>()
    var cancelled = false
    override fun request() = Request.Builder().url("https://r/tx").build()
    override fun queueSize() = 0L
    override fun send(text: String): Boolean { if (accept) sent += text; return accept }
    override fun send(bytes: ByteString) = accept
    override fun close(code: Int, reason: String?) = true
    override fun cancel() { cancelled = true }
  }

  private fun socket(ws: FakeWs = FakeWs()) = TxSocket(RttProbe()).also { it.ws = ws }
  private val start = JSONObject().put("type", "start").put("msgId", "m1")
  private val noop = object : TxListener {}

  @Test fun beginSendsStartOnALiveSocket() {
    val ws = FakeWs()
    assertTrue(socket(ws).begin(start, noop))
    assertEquals(1, ws.sent.size)
  }

  @Test fun beginReturnsFalseWhenDead() {
    val ws = FakeWs()
    val s = socket(ws)
    s.onError("E_TX_SOCKET", "reset") // failed before anyone took it: no listener to tell
    assertFalse(s.begin(start, noop))
    assertTrue(ws.sent.isEmpty())
  }

  @Test fun beginReturnsFalseWhenSendFails() {
    assertFalse(socket(FakeWs(accept = false)).begin(start, noop))
  }

  @Test fun closingFrameMarksUnusable() {
    val s = socket()
    s.onClosing()
    assertFalse(s.usable)
  }

  @Test fun sendFallsBackToAFreshSocketWhenTheSpareIsDead() {
    val deadWs = FakeWs()
    val dead = socket(deadWs).also { it.onClosing() }
    val freshWs = FakeWs()
    val fresh = socket(freshWs)
    val used = TxStart.begin(dead, { fresh }, start, noop)
    assertSame(fresh, used)
    assertTrue(deadWs.cancelled)
    assertEquals(1, freshWs.sent.size)
  }

  @Test fun sendConnectsFreshWhenThereIsNoSpare() {
    val freshWs = FakeWs()
    val fresh = socket(freshWs)
    assertSame(fresh, TxStart.begin(null, { fresh }, start, noop))
    assertEquals(1, freshWs.sent.size)
  }
}
