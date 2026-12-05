package expo.modules.walkieservice

import java.util.TreeMap

/**
 * Small playout buffer between the rx socket and AudioTrack.
 * - Primed once preRollMs of audio is queued (or the message ended), so playback starts smoothly.
 * - Fast start: primed after [fastStartFrames] if audio is arriving at least [fastLeadMs] ahead of real time
 *   (the relay's replay backlog after a cold wake), since the burst will keep the buffer fed.
 * - Pops frames in seq order starting at seq 0 (the relay always replays from the start).
 * - A missing frame is skipped once [GAP_SKIP_FRAMES] later frames are queued behind it, or after end.
 * - Live talk ([dropSilenceAboveMs] set, live talk spec §7.2): while more than that is queued, quiet frames are
 *   dropped instead of played, so delay from a network stall doesn't build up over a long conversation.
 */
class JitterBuffer(
  preRollMs: Int = 150,
  private val frameMs: Int = 20,
  private val fastStartFrames: Int = 3,
  private val fastLeadMs: Int = 40,
  private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
  private val dropSilenceAboveMs: Int? = null,
  private val silenceRms: Double = 600.0,
) {
  private val preRollFrames = (preRollMs + frameMs - 1) / frameMs
  private var firstPushAt: Long? = null
  private var received = 0L
  private val frames = TreeMap<Long, AudioFrame>()
  private var nextSeq = 0L
  private var ended = false
  private var primed = false
  private var discarding = false
  private var framesIn = 0L

  var firstPlayedSeq: Long? = null
    private set
  var skippedFrames = 0
    private set
  /** Quiet frames dropped to catch up (live talk). */
  var droppedSilent = 0
    private set
  /** Dry spells: times playback was waiting for a frame after it had started, before the end. */
  var underruns = 0
    private set
  private var dry = false

  @Synchronized fun push(f: AudioFrame) {
    if (discarding) { framesIn++; return }
    if (f.seq < nextSeq || frames.containsKey(f.seq)) return // late or duplicate
    framesIn++
    frames[f.seq] = f
    received++
    val now = clock()
    val t0 = firstPushAt ?: now.also { firstPushAt = it }
    val leadMs = received * frameMs - (now - t0)
    if (frames.size >= preRollFrames || (frames.size >= fastStartFrames && leadMs >= fastLeadMs)) primed = true
  }

  /** Audio waiting to be played, in ms. */
  @Synchronized fun queuedMs(): Long = frames.size.toLong() * frameMs

  @Synchronized fun isPrimed(): Boolean = primed

  @Synchronized fun pop(): AudioFrame? {
    while (true) {
      val f = popOne() ?: return null
      val limit = dropSilenceAboveMs
      if (limit != null && !ended && frames.size.toLong() * frameMs > limit && Segmenter.rms(f.payload) < silenceRms) {
        droppedSilent++
        continue
      }
      return f
    }
  }

  private fun popOne(): AudioFrame? {
    val exact = frames.remove(nextSeq)
    val f = when {
      exact != null -> exact
      frames.isEmpty() -> return starved()
      ended || frames.size >= GAP_SKIP_FRAMES -> {
        val first = frames.pollFirstEntry()!!.value
        skippedFrames += (first.seq - nextSeq).toInt()
        first
      }
      else -> return starved()
    }
    dry = false
    nextSeq = f.seq + 1
    if (firstPlayedSeq == null) firstPlayedSeq = f.seq
    return f
  }

  private fun starved(): AudioFrame? {
    if (firstPlayedSeq != null && !ended && !dry) {
      dry = true
      underruns++
    }
    return null
  }

  @Synchronized fun markEnded() {
    ended = true
    primed = true
  }

  @Synchronized fun isDrained(): Boolean = ended && frames.isEmpty()

  /** Frames that arrived for this message (duplicates aside), including those dropped after [discard]. */
  @Synchronized fun framesReceived(): Long = framesIn

  /** The relay said the message is over (or the socket failed), whether or not frames are still queued. */
  @Synchronized fun isEnded(): Boolean = ended

  /**
   * For a held message (never played here): drops what's queued and every later frame, so a long message
   * doesn't pile up in memory while the socket stays open to its end. The audio stays in the relay's history.
   */
  @Synchronized fun discard() {
    discarding = true
    frames.clear()
  }

  companion object {
    const val GAP_SKIP_FRAMES = 3
  }
}
