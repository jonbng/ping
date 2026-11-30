package expo.modules.walkieservice

import java.util.TreeMap

/**
 * Small playout buffer between the rx socket and AudioTrack.
 * - Primed once preRollMs of audio is queued (or the message ended), so playback starts smoothly.
 * - Pops frames in seq order starting at seq 0 (the relay always replays from the start).
 * - A missing frame is skipped once [GAP_SKIP_FRAMES] later frames are queued behind it, or after end.
 */
class JitterBuffer(preRollMs: Int = 150, frameMs: Int = 20) {
  private val preRollFrames = (preRollMs + frameMs - 1) / frameMs
  private val frames = TreeMap<Long, AudioFrame>()
  private var nextSeq = 0L
  private var ended = false
  private var primed = false

  var firstPlayedSeq: Long? = null
    private set
  var skippedFrames = 0
    private set

  @Synchronized fun push(f: AudioFrame) {
    if (f.seq < nextSeq || frames.containsKey(f.seq)) return // late or duplicate
    frames[f.seq] = f
    if (frames.size >= preRollFrames) primed = true
  }

  @Synchronized fun isPrimed(): Boolean = primed

  @Synchronized fun pop(): AudioFrame? {
    val exact = frames.remove(nextSeq)
    val f = when {
      exact != null -> exact
      frames.isEmpty() -> return null
      ended || frames.size >= GAP_SKIP_FRAMES -> {
        val first = frames.pollFirstEntry()!!.value
        skippedFrames += (first.seq - nextSeq).toInt()
        first
      }
      else -> return null
    }
    nextSeq = f.seq + 1
    if (firstPlayedSeq == null) firstPlayedSeq = f.seq
    return f
  }

  @Synchronized fun markEnded() {
    ended = true
    primed = true
  }

  @Synchronized fun isDrained(): Boolean = ended && frames.isEmpty()

  companion object {
    const val GAP_SKIP_FRAMES = 3
  }
}
