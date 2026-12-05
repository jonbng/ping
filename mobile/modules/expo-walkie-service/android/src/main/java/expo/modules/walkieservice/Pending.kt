package expo.modules.walkieservice

import java.io.Closeable

/**
 * Hands a resource opened in one place (e.g. the FCM handler) to the code that will use it (the service),
 * keyed by message id. Entries nobody takes within [ttlMs] are closed by [sweep], so they can't leak.
 */
class Pending<T : Closeable>(
  private val ttlMs: Long = 30_000,
  private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
) {
  private val items = HashMap<String, Pair<Long, T>>()

  /** False (and [v] is not stored) if [id] is already pending. */
  @Synchronized fun put(id: String, v: T): Boolean {
    if (items.containsKey(id)) return false
    items[id] = clock() to v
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
}
