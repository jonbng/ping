package expo.modules.walkieservice

import java.io.Closeable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * One message's receive side: the /rx socket feeding a jitter buffer, plus its latency marks.
 * It can be opened before the foreground service exists (from the FCM handler, see [EarlyRx]),
 * so it reports errors on [WalkieBus] itself rather than through the service.
 */
class RxPipe(val client: RelayClient, val msgId: String, val marks: Marks) : Closeable {
  val buffer = JitterBuffer()
  val phases = PhaseTimes()
  @Volatile var truncated = false
    private set
  private var handle: RelayClient.RxHandle? = null

  fun open() {
    marks.mark("rxOpening")
    handle = client.openRx(msgId, object : RxListener {
      override fun onOpen() = marks.mark("rxConnected")
      override fun onFrame(frame: AudioFrame) = buffer.push(frame)
      override fun onEnd(truncated: Boolean) {
        this@RxPipe.truncated = truncated
        buffer.markEnded()
      }
      override fun onError(code: String, message: String) {
        WalkieLog.i("rx", "$msgId error $code $message")
        WalkieBus.emit("onError", mapOf("code" to code, "message" to message))
        truncated = true
        buffer.markEnded()
      }
    }, phases)
  }

  override fun close() {
    handle?.close()
  }
}

/** Rx sockets opened by the FCM handler before the service starts, waiting to be adopted (spec A2). */
object EarlyRx {
  private const val TTL_MS = 30_000L
  private val pending = Pending<RxPipe>(TTL_MS)
  private val sweeper = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "walkie-early-rx").apply { isDaemon = true } }

  /** Starts connecting now; the service picks the pipe up with [take]. A second begin for the same id is ignored. */
  fun begin(cfg: WalkieConfig, msgId: String, wokenAt: Long) {
    pending.sweep()
    val pipe = RxPipe(RelayClient(cfg), msgId, Marks(msgId, "receiver").apply { markAt("woken", wokenAt) })
    pipe.open()
    if (!pending.put(msgId, pipe)) pipe.close()
    // If the service never adopts it (e.g. refused a foreground start), close it once it expires.
    sweeper.schedule({ pending.sweep() }, TTL_MS + 1_000, TimeUnit.MILLISECONDS)
  }

  fun take(msgId: String): RxPipe? = pending.take(msgId)

  fun discard(msgId: String) = pending.discard(msgId)
}
