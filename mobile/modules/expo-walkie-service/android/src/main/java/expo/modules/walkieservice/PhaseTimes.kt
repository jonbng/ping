package expo.modules.walkieservice

import okhttp3.Dns
import java.net.InetAddress
import java.net.Socket
import java.net.SocketAddress
import javax.net.SocketFactory

/**
 * Times one WebSocket connect (receiver marks dnsMs, tcpMs, tlsUpgradeMs). OkHttp's WebSocket connect
 * replaces the client's EventListener, so instead this wraps the [Dns] and [SocketFactory] it keeps:
 * DNS lookup; TCP connect; TCP connected → [opened] (TLS handshake + HTTP upgrade). A phase that didn't
 * happen is absent.
 */
class PhaseTimes(private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() }) {
  private var dnsStart: Long? = null
  private var dnsEnd: Long? = null
  private var tcpStart: Long? = null
  private var tcpEnd: Long? = null
  private var openedAt: Long? = null

  fun dns(delegate: Dns = Dns.SYSTEM): Dns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
      val t = clock()
      synchronized(this@PhaseTimes) { if (dnsStart == null) dnsStart = t }
      return delegate.lookup(hostname).also { synchronized(this@PhaseTimes) { dnsEnd = clock() } }
    }
  }

  fun socketFactory(delegate: SocketFactory = SocketFactory.getDefault()): SocketFactory = object : SocketFactory() {
    override fun createSocket(): Socket = TimedSocket()
    override fun createSocket(host: String, port: Int) = delegate.createSocket(host, port)
    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int) =
      delegate.createSocket(host, port, localHost, localPort)
    override fun createSocket(host: InetAddress, port: Int) = delegate.createSocket(host, port)
    override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int) =
      delegate.createSocket(address, port, localAddress, localPort)
  }

  /** The WebSocket is open (TLS done, upgrade response received). */
  @Synchronized fun opened() { if (openedAt == null) openedAt = clock() }

  @Synchronized fun durations(): Map<String, Long> {
    val out = LinkedHashMap<String, Long>()
    span(dnsStart, dnsEnd)?.let { out["dnsMs"] = it }
    span(tcpStart, tcpEnd)?.let { out["tcpMs"] = it }
    span(tcpEnd, openedAt)?.let { out["tlsUpgradeMs"] = it }
    return out
  }

  private fun span(a: Long?, b: Long?): Long? = if (a != null && b != null) b - a else null

  /** A plain socket whose connect() is timed; OkHttp creates it unconnected, then calls connect(address, timeout). */
  private inner class TimedSocket : Socket() {
    override fun connect(endpoint: SocketAddress, timeout: Int) {
      val t = clock()
      synchronized(this@PhaseTimes) { if (tcpStart == null) tcpStart = t }
      super.connect(endpoint, timeout)
      synchronized(this@PhaseTimes) { tcpEnd = clock() }
    }
  }
}
