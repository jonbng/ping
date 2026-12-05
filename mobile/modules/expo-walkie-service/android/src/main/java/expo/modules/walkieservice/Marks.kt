package expo.modules.walkieservice

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Latency marks for one message (spec §7). Values are monotonic ms relative to the first mark;
 * the relay anchors them to its own clock using the socket RTT.
 */
class Marks(
  val msgId: String,
  val role: String,
  private val clock: () -> Long = { SystemClock.elapsedRealtime() },
) {
  private var origin: Long? = null
  private val values = LinkedHashMap<String, Long>()

  @Synchronized fun mark(name: String) = markAt(name, clock())

  /** Records a mark at an elapsedRealtime timestamp captured elsewhere (e.g. in the FCM handler). */
  @Synchronized fun markAt(name: String, at: Long) {
    if (values.containsKey(name)) return
    val o = origin ?: at.also { origin = it }
    values[name] = at - o
  }

  @Synchronized fun set(name: String, value: Long) {
    values[name] = value
  }

  @Synchronized fun toMap(): Map<String, Long> = LinkedHashMap(values)
}

/** Logs to logcat (tag "Walkie") and to filesDir/walkie.log, which survives cold wakes with no debugger. */
object WalkieLog {
  private const val TAG = "Walkie"
  private const val MAX_BYTES = 1_000_000L
  private var file: File? = null
  private val fmt = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)

  fun init(ctx: Context) {
    if (file == null) file = File(ctx.applicationContext.filesDir, "walkie.log")
  }

  @Synchronized fun i(tag: String, msg: String) {
    Log.i(TAG, "[$tag] $msg")
    val f = file ?: return
    try {
      if (f.length() > MAX_BYTES) f.renameTo(File(f.parentFile, "walkie.log.1"))
      f.appendText("${fmt.format(Date())} [$tag] $msg\n")
    } catch (_: Exception) {
      // Logging must never break audio.
    }
  }
}
