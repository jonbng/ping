package expo.modules.walkieservice

import okhttp3.Dns
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket

// OkHttp's WebSocket connect replaces the client's EventListener, so phases are timed through the
// Dns and SocketFactory it keeps, plus onOpen.
class PhaseTimesTest {
  @Test fun dnsWrapperTimesTheLookup() {
    var now = 0L
    val p = PhaseTimes { now }
    val slowDns = object : Dns {
      override fun lookup(hostname: String): List<InetAddress> {
        assertEquals("relay.example", hostname)
        now += 15
        return listOf(InetAddress.getLoopbackAddress())
      }
    }
    p.dns(slowDns).lookup("relay.example")
    assertEquals(15L, p.durations()["dnsMs"])
  }

  @Test fun socketFactoryTimesTcpConnectThenOpenGivesTlsUpgrade() {
    var now = 100L
    val p = PhaseTimes { now }
    ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { server ->
      val s = p.socketFactory().createSocket()
      now = 110
      s.connect(InetSocketAddress(InetAddress.getLoopbackAddress(), server.localPort), 1_000)
      // connect() read the clock at start (110) and end (110): 0 ms on loopback with a frozen clock
      s.close()
    }
    now = 170
    p.opened()
    val d = p.durations()
    assertEquals(0L, d["tcpMs"])
    assertEquals(60L, d["tlsUpgradeMs"])
  }

  @Test fun nothingRecordedMeansNoKeys() {
    assertTrue(PhaseTimes { 0L }.durations().isEmpty())
  }

  @Test fun openWithoutConnectHasNoTlsUpgrade() {
    val p = PhaseTimes { 5L }
    p.opened()
    assertTrue(p.durations().isEmpty())
  }
}
