package expo.modules.walkieservice

/**
 * Receiver-side guard for incoming messages. The relay already queues per receiver, but a delayed FCM push,
 * a duplicate FCM delivery, or a warm-socket wake racing a push can still deliver an overlapping or repeated
 * message. This plays one message at a time in arrival order, never cuts off the current one, and drops
 * wakes for messages that are active, queued, or were played recently.
 */
class RxScheduler<T>(private val recentCapacity: Int = 64) {
  private val queue = ArrayDeque<Pair<String, T>>()
  private val recent = LinkedHashSet<String>()

  var active: String? = null
    private set

  /** Returns [item] if it should start now; null if it was queued or dropped as a duplicate. */
  @Synchronized fun offer(id: String, item: T): T? {
    if (id == active || id in recent || queue.any { it.first == id }) return null
    if (active == null) {
      active = id
      return item
    }
    queue.addLast(id to item)
    return null
  }

  /** True if [id] is waiting behind the active message (not active, not a duplicate). */
  @Synchronized fun isQueued(id: String): Boolean = queue.any { it.first == id }

  /** Marks [id] as played. Returns the next queued item to start, or null. Ignored if [id] isn't active. */
  @Synchronized fun finish(id: String): T? {
    if (id != active) return null
    remember(id)
    val next = queue.removeFirstOrNull()
    active = next?.first
    return next?.second
  }

  private fun remember(id: String) {
    recent.add(id)
    while (recent.size > recentCapacity) recent.remove(recent.first())
  }
}
