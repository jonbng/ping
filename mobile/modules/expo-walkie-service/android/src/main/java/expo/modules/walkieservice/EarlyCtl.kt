package expo.modules.walkieservice

/**
 * Live stream frames (and their end) that arrived on /ctl before the service adopted the stream: the socket
 * opens as the app becomes visible, and the first "incoming" of a call may start the service, which takes a
 * moment to spin up. Held per stream number, capped, and handed over when the service adopts the stream —
 * the same idea as [EarlyRx] for the cold path.
 */
object EarlyCtl {
  class Held(val frames: ArrayList<AudioFrame> = ArrayList()) {
    var ended = false
    var truncated = false
  }

  /** Generous: adoption takes a few hundred ms; beyond this the spin-up failed anyway. */
  const val MAX_FRAMES = 250 // 5 s at 20 ms frames
  /** Stream numbers are sequential per relay; a pile of unadopted ones means they're all stale. */
  const val MAX_STREAMS = 8
  private val held = HashMap<Long, Held>()

  @Synchronized fun hold(stream: Long, frame: AudioFrame) {
    sweep()
    val h = held.getOrPut(stream) { Held() }
    if (h.ended) return
    if (h.frames.size >= MAX_FRAMES) {
      // Way past any plausible adoption: stop buffering rather than pile up (a dead spin-up).
      h.frames.clear()
      h.ended = true
      h.truncated = true
      return
    }
    h.frames.add(frame)
  }

  @Synchronized fun end(stream: Long, truncated: Boolean) {
    sweep()
    val h = held.getOrPut(stream) { Held() }
    h.ended = true
    h.truncated = h.truncated || truncated
  }

  /** The stream's held frames and end state, removed. Null if nothing ever arrived for it. */
  @Synchronized fun take(stream: Long): Held? = held.remove(stream)

  @Synchronized fun clear() = held.clear()

  /** Unadopted streams past the cap are stale (numbers are sequential): forget them all. */
  @Synchronized private fun sweep() {
    if (held.size > MAX_STREAMS) held.clear()
  }
}
