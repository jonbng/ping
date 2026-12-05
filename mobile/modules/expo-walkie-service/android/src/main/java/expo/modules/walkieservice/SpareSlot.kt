package expo.modules.walkieservice

/**
 * Keeps one ready-made resource (a pre-connected send socket) while the app is in the foreground.
 * [take] hands it out and immediately makes the next one; an unusable spare is closed instead of returned.
 * Going to the background closes the spare, never one already taken.
 */
class SpareSlot<T>(
  private val factory: () -> T?,
  private val usable: (T) -> Boolean,
  private val close: (T) -> Unit,
  /** False when building the next one is expensive and must not happen on the hot path; call [replace] later. */
  private val refillOnTake: Boolean = true,
) {
  private var foreground = false
  private var spare: T? = null

  @Synchronized fun setForeground(on: Boolean) {
    foreground = on
    if (on) {
      if (spare == null) spare = factory()
    } else {
      spare?.let(close)
      spare = null
    }
  }

  @Synchronized fun take(): T? {
    val s = spare
    spare = null
    val result = if (s != null && usable(s)) s else { s?.let(close); null }
    if (foreground && refillOnTake) spare = factory()
    return result
  }

  /** In the foreground, makes sure a usable spare is held: keeps a usable one, otherwise (re)builds. No-op in the background. */
  @Synchronized fun ensure() {
    if (!foreground) return
    val s = spare
    if (s != null && usable(s)) return
    s?.let(close)
    spare = factory()
  }

  /** Drops the current spare (e.g. the network changed under it) and makes a fresh one if in the foreground. */
  @Synchronized fun replace() {
    spare?.let(close)
    spare = null
    if (foreground) spare = factory()
  }
}
