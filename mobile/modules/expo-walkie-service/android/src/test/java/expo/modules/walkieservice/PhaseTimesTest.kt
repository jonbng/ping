package expo.modules.walkieservice

import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetSocketAddress
import java.net.Proxy

class PhaseTimesTest {
  private val req = Request.Builder().url("https://relay.example/rx/m1").build()
  private val call = OkHttpClient().newCall(req)
  private val addr = InetSocketAddress.createUnresolved("relay.example", 443)
  private val resp = Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(101).message("Switching").build()

  @Test fun durationsFromEvents() {
    var now = 0L
    val p = PhaseTimes { now }
    now = 0; p.dnsStart(call, "relay.example")
    now = 15; p.dnsEnd(call, "relay.example", emptyList())
    now = 15; p.connectStart(call, addr, Proxy.NO_PROXY)
    now = 30; p.secureConnectStart(call)
    now = 55; p.secureConnectEnd(call, null)
    now = 60; p.connectEnd(call, addr, Proxy.NO_PROXY, Protocol.HTTP_1_1)
    now = 90; p.responseHeadersEnd(call, resp)
    assertEquals(mapOf("dnsMs" to 15L, "tcpMs" to 15L, "tlsMs" to 25L, "upgradeMs" to 30L), p.durations())
  }

  @Test fun reusedConnectionHasNoDnsOrTcp() {
    var now = 0L
    val p = PhaseTimes { now }
    now = 5; p.connectionAcquired(call, okhttp3Connection())
    now = 40; p.responseHeadersEnd(call, resp)
    assertEquals(setOf("upgradeMs"), p.durations().keys)
  }

  @Test fun plainTcpHasNoTls() {
    var now = 0L
    val p = PhaseTimes { now }
    now = 0; p.connectStart(call, addr, Proxy.NO_PROXY)
    now = 20; p.connectEnd(call, addr, Proxy.NO_PROXY, Protocol.HTTP_1_1)
    now = 45; p.responseHeadersEnd(call, resp)
    assertEquals(mapOf("tcpMs" to 20L, "upgradeMs" to 25L), p.durations())
  }

  private fun okhttp3Connection(): okhttp3.Connection = object : okhttp3.Connection {
    override fun route() = throw UnsupportedOperationException()
    override fun socket() = throw UnsupportedOperationException()
    override fun handshake() = null
    override fun protocol() = Protocol.HTTP_1_1
  }
}
