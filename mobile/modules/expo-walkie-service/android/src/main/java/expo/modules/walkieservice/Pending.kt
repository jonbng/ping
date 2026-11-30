package expo.modules.walkieservice

import java.io.Closeable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Hands a resource opened in one place (e.g. the FCM handler) to the code that will use it (the service),
 * keyed by message id. Entries nobody takes within [ttlMs] are closed by [sweep], so they can't leak;
 * with [schedule], every put also schedules that sweep, so an orphan closes even if nothing else happens.
 */
class Pending<T : Closeable>(
  private val ttlMs: Long = 30_000,
  private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
  private val schedule: ((delayMs: Long, task: () -> Unit) -> Unit)? = null,
) {
  private val items = HashMap<String, Pair<Long, T>>()

  /** False (and [v] is not stored) if [id] is already pending. */
  @Synchronized fun put(id: String, v: T): Boolean {
    if (items.containsKey(id)) return false
    items[id] = clock() to v
    schedule?.invoke(ttlMs + 1_000) { sweep() }
    return true
  }

  @Synchronized fun take(id: String): T? = items.remove(id)?.second

  fun discard(id: String) {
    val v = synchronized(this) { items.remove(id)?.second }
    v?.let(::closeQuietly)
  }

  fun sweep() {
    val now = clock()
    val expired = synchronized(this) {
      val ids = items.filterValues { now - it.first > ttlMs }.keys.toList()
      ids.mapNotNull { items.remove(it)?.second }
    }
    expired.forEach(::closeQuietly)
  }

  private fun closeQuietly(c: Closeable) = try { c.close() } catch (_: Exception) {}

  companion object {
    private val executor = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "walkie-pending").apply { isDaemon = true } }
    /** Runs sweeps on one shared daemon thread. */
    val daemonSchedule: (Long, () -> Unit) -> Unit = { delay, task -> executor.schedule(task, delay, TimeUnit.MILLISECONDS) }
  }
}
