package expo.modules.walkieservice

import android.os.SystemClock
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

interface TxListener {
  fun onOpen() {}
  fun onError(code: String, message: String) {}
}

interface RxListener {
  fun onOpen() {}
  fun onFrame(frame: AudioFrame)
  fun onEnd(truncated: Boolean)
  fun onError(code: String, message: String)
}

/**
 * Sender side of one message. It can be connected ahead of time (a spare) and given its message later with
 * [begin]. Frames sent before the socket opens are queued by OkHttp.
 */
class TxSocket internal constructor(private val rtt: RttProbe) : Closeable {
  internal lateinit var ws: WebSocket
  private var listener: TxListener? = null
  private var opened = false
  @Volatile private var dead = false

  val rttMs: Long get() = rtt.rttMs
  /** False once the socket failed or closed: a spare in that state must not be used. */
  val usable: Boolean get() = !dead

  /**
   * Sends "start" now; [listener] gets onOpen right away if the socket is already open, else when it opens.
   * Returns false (nothing sent) if the socket already failed or is closing, or OkHttp refused the frame:
   * the caller must use a fresh socket (see [TxStart.begin]).
   */
  fun begin(start: JSONObject, listener: TxListener): Boolean {
    val alreadyOpen = synchronized(this) {
      if (dead) return false
      this.listener = listener
      opened
    }
    if (!ws.send(start.toString())) {
      dead = true
      return false
    }
    if (alreadyOpen) listener.onOpen()
    return true
  }

  internal fun onOpen() {
    rtt.ping(ws)
    val l = synchronized(this) {
      opened = true
      listener
    }
    l?.onOpen()
  }

  internal fun onError(code: String, message: String) {
    val l = synchronized(this) {
      if (code == "E_TX_SOCKET") dead = true
      listener
    }
    l?.onError(code, message)
  }

  /** The relay sent a close frame (e.g. it's restarting): unusable from now on. */
  internal fun onClosing() {
    synchronized(this) { dead = true }
  }

  internal fun onClosed() { dead = true }

  override fun close() = abort()

  fun sendFrame(f: AudioFrame) {
    ws.send(FrameCodec.encode(f).toByteString())
  }

  /**
   * Ends this message. [roll] keeps the socket open for the next utterance of the same call (the relay said
   * it can, see [RelayCaps.txRoll]): no TLS handshake per sentence. The relay ends the message on "end";
   * the next "start" on this socket rolls straight into it.
   */
  fun end(roll: Boolean = false) {
    ws.send("""{"type":"end"}""")
    if (!roll) ws.close(1000, "end") // OkHttp flushes queued messages before the close frame
  }
  fun abort() {
    dead = true
    ws.cancel()
  }
}

internal class RttProbe {
  @Volatile var rttMs: Long = 0
  private var sentAt = 0L
  fun ping(ws: WebSocket) {
    sentAt = SystemClock.elapsedRealtime()
    ws.send("""{"type":"ping","t":${System.currentTimeMillis()}}""")
  }
  fun onPong() {
    rttMs = SystemClock.elapsedRealtime() - sentAt
  }
}

/** OkHttp client for the relay protocol (spec §5.1). */
class RelayClient(private val cfg: WalkieConfig, private val http: OkHttpClient = shared) {

  private fun wsUrl(path: String): String {
    val q = "deviceId=${enc(cfg.deviceId)}&secret=${enc(cfg.secret)}&token=${enc(cfg.token)}"
    return "${cfg.relayUrl.trimEnd('/')}$path?$q"
  }

  private fun httpBase() = cfg.relayUrl.trimEnd('/').replaceFirst(Regex("^ws"), "http")

  /** Opens /tx without sending anything yet; call [TxSocket.begin] with the "start" frame. */
  fun connectTx(): TxSocket {
    val rtt = RttProbe()
    val socket = TxSocket(rtt)
    socket.ws = http.newWebSocket(Request.Builder().url(wsUrl("/tx")).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) = socket.onOpen()
      override fun onMessage(webSocket: WebSocket, text: String) {
        val o = JSONObject(text)
        when (o.optString("type")) {
          "pong" -> rtt.onPong()
          "error" -> socket.onError(o.optString("code"), o.optString("message"))
        }
      }
      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
        socket.onError("E_TX_SOCKET", t.message ?: t.toString())
      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        socket.onClosing()
        webSocket.close(1000, null)
      }
      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = socket.onClosed()
    })
    return socket
  }

  /** Opens /tx and immediately queues "start" so the relay can wake the receiver ASAP. */
  fun openTx(start: JSONObject, listener: TxListener): TxSocket = connectTx().also { it.begin(start, listener) }

  /** Opens /rx/:msgId: the relay replays from frame 0, then streams live, then sends end. */
  fun openRx(msgId: String, listener: RxListener, phases: PhaseTimes? = null): RxHandle {
    val rtt = RttProbe()
    var done = false
    // Not an EventListener: OkHttp's WebSocket connect replaces it. It keeps dns and socketFactory.
    val client = if (phases != null) http.newBuilder().dns(phases.dns()).socketFactory(phases.socketFactory()).build() else http
    val ws = client.newWebSocket(Request.Builder().url(wsUrl("/rx/${enc(msgId)}")).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        phases?.opened()
        listener.onOpen()
        rtt.ping(webSocket)
      }
      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        try {
          listener.onFrame(FrameCodec.decode(bytes.toByteArray()))
        } catch (e: IllegalArgumentException) {
          WalkieLog.i("rx", "bad frame: ${e.message}")
        }
      }
      override fun onMessage(webSocket: WebSocket, text: String) {
        val o = JSONObject(text)
        when (o.optString("type")) {
          "pong" -> rtt.onPong()
          "end" -> { done = true; listener.onEnd(o.optBoolean("truncated", false)) }
          "error" -> { done = true; listener.onError(o.optString("code"), o.optString("message")) }
        }
      }
      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (!done) { done = true; listener.onError("E_RX_SOCKET", t.message ?: t.toString()) }
      }
      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (!done) { done = true; listener.onEnd(true) }
      }
    })
    return RxHandle(ws, rtt)
  }

  class RxHandle internal constructor(private val ws: WebSocket, private val rtt: RttProbe) : Closeable {
    val rttMs: Long get() = rtt.rttMs
    override fun close() = ws.cancel()
  }

  /** A sendable control socket. */
  interface Control : Closeable {
    /** False if not connected right now (the message is dropped). */
    fun send(text: String): Boolean
  }

  /**
   * The long-lived /ctl socket (warm mode and live-talk presence, see [ControlLink]): the relay uses it instead
   * of FCM, and — when the app said {here, streams:true} — live audio arrives on it too, as stream frames.
   * Reconnects with backoff 1–30 s; [onOpen] runs on every (re)connect.
   */
  fun openControl(onOpen: () -> Unit = {}, onMessage: (JSONObject) -> Unit, onBytes: ((ByteArray) -> Unit)? = null): Control {
    val ctl = ControlSocket(onOpen, onMessage, onBytes)
    ctl.connect()
    return ctl
  }

  private inner class ControlSocket(
    private val onOpen: () -> Unit,
    private val onMessage: (JSONObject) -> Unit,
    private val onBytes: ((ByteArray) -> Unit)?,
  ) : Control {
    @Volatile private var open = false

    override fun send(text: String): Boolean {
      val w = ws ?: return false
      return open && w.send(text)
    }

    @Volatile private var closed = false
    @Volatile private var ws: WebSocket? = null
    private var backoffMs = 1_000L
    private var retry: ScheduledFuture<*>? = null

    fun connect() {
      if (closed) return
      val socket = http.newWebSocket(Request.Builder().url(wsUrl("/ctl")).build(), object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          backoffMs = 1_000L
          open = true
          WalkieLog.i("ctl", "connected")
          try { onOpen() } catch (e: Exception) { WalkieLog.i("ctl", "onOpen failed: ${e.message}") }
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
          try { onMessage(JSONObject(text)) } catch (e: Exception) { WalkieLog.i("ctl", "bad message: ${e.message}") }
        }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          try { onBytes?.invoke(bytes.toByteArray()) } catch (e: Exception) { WalkieLog.i("ctl", "bad frame: ${e.message}") }
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          open = false
          reconnect("failure: ${t.message}")
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          open = false
          reconnect("closed $code")
        }
      })
      ws = socket
      // close() may have run while we were creating the socket; it couldn't see this one, so cancel it here.
      if (closed) socket.cancel()
    }

    private fun reconnect(why: String) {
      if (closed) return
      WalkieLog.i("ctl", "$why; retry in ${backoffMs} ms")
      retry = scheduler.schedule({ connect() }, backoffMs, TimeUnit.MILLISECONDS)
      backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
    }

    override fun close() {
      closed = true
      open = false
      retry?.cancel(false)
      ws?.close(1000, "off")
    }
  }

  /**
   * Round-trip time to the relay: the minimum of [samples] GET /health requests on a kept-alive connection
   * (the first one may include connection setup; the minimum filters that out). Calls back with 0 if all fail.
   */
  fun measureRtt(samples: Int = 4, onDone: (Long) -> Unit) {
    probeExecutor.execute {
      var best = Long.MAX_VALUE
      repeat(samples) {
        val t = SystemClock.elapsedRealtime()
        try {
          http.newCall(Request.Builder().url(httpBase() + "/health").build()).execute().use { r ->
            if (r.isSuccessful) best = minOf(best, SystemClock.elapsedRealtime() - t)
          }
        } catch (e: IOException) {
          WalkieLog.i("http", "rtt probe failed: ${e.message}")
        }
      }
      onDone(if (best == Long.MAX_VALUE) 0 else best)
    }
  }

  /** Fire-and-forget JSON POST (/register, /played, /metrics). */
  fun post(path: String, body: JSONObject, onDone: ((ok: Boolean) -> Unit)? = null) {
    val req = Request.Builder()
      .url(httpBase() + path)
      .header("x-ping-secret", cfg.secret)
      .header("Authorization", "Bearer ${cfg.token}")
      .post(body.toString().toRequestBody("application/json".toMediaType()))
      .build()
    http.newCall(req).enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        WalkieLog.i("http", "POST $path failed: ${e.message}")
        onDone?.invoke(false)
      }
      override fun onResponse(call: Call, response: Response) {
        response.use {
          if (!it.isSuccessful) WalkieLog.i("http", "POST $path → ${it.code}")
          onDone?.invoke(it.isSuccessful)
        }
      }
    })
  }

  companion object {
    val shared: OkHttpClient by lazy {
      OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS) // websockets: no read timeout
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
        .also {
          // Debug builds: expo-dev-launcher's network inspector instruments OkHttp and delayed our WebSocket
          // upgrade by ~1 s. Disabled via expo-build-properties android.networkInspector=false (app.json); warn if it ever comes back.
          if (it.interceptors.isNotEmpty() || it.networkInterceptors.isNotEmpty())
            WalkieLog.i("http", "WARNING: OkHttp interceptors attached (latency may be skewed): ${it.interceptors} ${it.networkInterceptors}")
        }
    }
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val probeExecutor = Executors.newSingleThreadExecutor()
    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")
  }
}
