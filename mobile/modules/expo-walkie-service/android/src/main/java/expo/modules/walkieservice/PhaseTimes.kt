package expo.modules.walkieservice

import okhttp3.Call
import okhttp3.Connection
import okhttp3.EventListener
import okhttp3.Handshake
import okhttp3.Protocol
import okhttp3.Response
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy

/**
 * Splits a WebSocket connect into non-overlapping phases (receiver marks dnsMs, tcpMs, tlsMs, upgradeMs):
 * DNS lookup; TCP connect (until TLS starts, or until connected for plain ws://); TLS handshake;
 * connected → upgrade response headers. A phase that didn't happen (pooled connection) is absent.
 */
class PhaseTimes(private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() }) : EventListener() {
  private var dnsStart: Long? = null
  private var dnsEnd: Long? = null
  private var connectStart: Long? = null
  private var secureStart: Long? = null
  private var secureEnd: Long? = null
  private var connected: Long? = null
  private var headersEnd: Long? = null

  override fun dnsStart(call: Call, domainName: String) { dnsStart = clock() }
  override fun dnsEnd(call: Call, domainName: String, inetAddressList: List<InetAddress>) { dnsEnd = clock() }
  override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) { connectStart = clock() }
  override fun secureConnectStart(call: Call) { secureStart = clock() }
  override fun secureConnectEnd(call: Call, handshake: Handshake?) { secureEnd = clock() }
  override fun connectEnd(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy, protocol: Protocol?) { connected = clock() }
  override fun connectionAcquired(call: Call, connection: Connection) { if (connected == null) connected = clock() }
  override fun responseHeadersEnd(call: Call, response: Response) { headersEnd = clock() }

  @Synchronized fun durations(): Map<String, Long> {
    val out = LinkedHashMap<String, Long>()
    span(dnsStart, dnsEnd)?.let { out["dnsMs"] = it }
    span(connectStart, secureStart ?: connected)?.let { out["tcpMs"] = it }
    span(secureStart, secureEnd)?.let { out["tlsMs"] = it }
    span(connected, headersEnd)?.let { out["upgradeMs"] = it }
    return out
  }

  private fun span(a: Long?, b: Long?): Long? = if (a != null && b != null) b - a else null
}
