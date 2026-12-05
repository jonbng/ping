package expo.modules.walkieservice

import org.json.JSONObject
import java.io.Closeable

/** The /tx "start" frame and the sender-side listener, shared by the early (button) and service paths. */
object TxStart {
  /** [mode] "live" marks latched talk (live talk spec §6.2); held talk is a "message". */
  fun json(cfg: WalkieConfig, to: String, msgId: String, mode: String = "message"): JSONObject = JSONObject()
    .put("type", "start").put("msgId", msgId).put("from", cfg.deviceId).put("to", to)
    .put("codec", "pcm16/16000").put("clientPressAt", System.currentTimeMillis())
    .put("senderName", cfg.displayName.ifEmpty { cfg.deviceId })
    .put("mode", mode)

  /**
   * Sends "start" on [candidate] (a spare or early socket) if it's still alive, otherwise closes it and sends
   * on a fresh socket from [connect]. Returns the socket that carries the message.
   */
  fun begin(candidate: TxSocket?, connect: () -> TxSocket, start: JSONObject, listener: TxListener): TxSocket {
    if (candidate != null) {
      if (candidate.begin(start, listener)) return candidate
      WalkieLog.i("tx", "spare socket was dead; connecting fresh")
      candidate.close()
    }
    val fresh = connect()
    fresh.begin(start, listener) // a brand-new socket only refuses if OkHttp is shutting down: onError reports it
    return fresh
  }

  fun listener(msgId: String, marks: Marks) = object : TxListener {
    override fun onOpen() = marks.mark("startSent")
    override fun onError(code: String, message: String) {
      WalkieLog.i("tx", "$msgId error $code $message")
      WalkieBus.emit("onError", mapOf("code" to code, "message" to message))
    }
  }
}

/** A send socket that already carries "start", waiting for the service to stream mic audio into it. */
class EarlyTxEntry(val socket: TxSocket, val marks: Marks) : Closeable {
  override fun close() = socket.close()
}

/** "start" leaves from the button handler, before the foreground service spins up (spec C1). */
object EarlyTx {
  // Closed after 30 s if the service never takes it, so no /tx socket lingers in the background.
  private val pending = Pending<EarlyTxEntry>(30_000L, schedule = Pending.daemonSchedule)

  fun put(msgId: String, socket: TxSocket, marks: Marks) {
    pending.sweep()
    if (!pending.put(msgId, EarlyTxEntry(socket, marks))) socket.close()
  }

  fun take(msgId: String): EarlyTxEntry? = pending.take(msgId)

  fun discard(msgId: String) = pending.discard(msgId)
}

/** The pre-connected send socket kept while the app is visible (spec C1). */
object SpareTx {
  @Volatile private var cfg: WalkieConfig? = null
  private val slot = SpareSlot<Pair<WalkieConfig, TxSocket>>(
    factory = { cfg?.let { c -> c to RelayClient(c).connectTx() } },
    usable = { it.second.usable },
    close = { it.second.close() },
  )

  fun setConfig(c: WalkieConfig?) {
    if (c == cfg) return
    cfg = c
    slot.replace()
  }

  fun setForeground(on: Boolean) = slot.setForeground(on)

  /** The spare, if it was made for [c] and is still usable; otherwise null (the caller connects fresh). */
  fun take(c: WalkieConfig): TxSocket? {
    val (made, socket) = slot.take() ?: return null
    if (made == c) return socket
    socket.close()
    return null
  }

  /** Touch-down: reconnect only if the spare is missing or dead. */
  fun ensure() = slot.ensure()

  fun onNetworkChanged() = slot.replace()
}
