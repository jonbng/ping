package expo.modules.walkieservice

/**
 * Cuts latched talk into utterances (live talk plan: "utterances are cut on the phone"). Each utterance becomes
 * one /tx message, so the relay never holds a long latch in memory and the transcript is per utterance.
 *
 * - An utterance ends after [silenceFrames] quiet frames in a row (700 ms at 20 ms frames), or at [maxFrames]
 *   (60 s), where the next one starts at once.
 * - Between utterances, the last [preRollFrames] frames (300 ms) are kept, so the first syllable isn't lost
 *   when speech starts again.
 * - [startInUtterance]: the latch began while a held message was already streaming; it continues as the
 *   first utterance.
 */
class Segmenter(
  private val silenceFrames: Int = 35,
  private val preRollFrames: Int = 15,
  private val maxFrames: Int = 3000,
  private val threshold: Double = 600.0,
  startInUtterance: Boolean = false,
) {
  sealed class Action {
    /** Open a new utterance and send these frames first (the pre-roll, oldest first). */
    class Start(val preRoll: List<ByteArray>) : Action()
    class Frame(val pcm: ByteArray) : Action()
    object End : Action()
  }

  private var inUtterance = startInUtterance
  private var quietRun = 0
  private var count = 0
  private val ring = ArrayDeque<ByteArray>()

  val speaking: Boolean get() = inUtterance

  fun push(pcm: ByteArray): List<Action> {
    val voiced = rms(pcm) >= threshold
    if (!inUtterance) {
      if (!voiced) {
        ring.addLast(pcm)
        while (ring.size > preRollFrames) ring.removeFirst()
        return emptyList()
      }
      val pre = ring.toList() + listOf(pcm) // the quiet lead-in, then the frame that started the speech
      ring.clear()
      inUtterance = true
      quietRun = 0
      count = pre.size
      return listOf(Action.Start(pre))
    }
    count++
    quietRun = if (voiced) 0 else quietRun + 1
    if (quietRun >= silenceFrames) {
      inUtterance = false
      quietRun = 0
      count = 0
      return listOf(Action.Frame(pcm), Action.End)
    }
    if (count >= maxFrames) {
      count = 0
      quietRun = 0
      return listOf(Action.Frame(pcm), Action.End, Action.Start(emptyList()))
    }
    return listOf(Action.Frame(pcm))
  }

  /** Unlatching: ends the current utterance, if any. */
  fun finish(): List<Action> {
    ring.clear()
    if (!inUtterance) return emptyList()
    inUtterance = false
    return listOf(Action.End)
  }

  companion object {
    /** RMS of little-endian PCM16. */
    fun rms(pcm: ByteArray): Double {
      val n = pcm.size / 2
      if (n == 0) return 0.0
      var sum = 0.0
      for (i in 0 until n) {
        val s = ((pcm[2 * i + 1].toInt() shl 8) or (pcm[2 * i].toInt() and 0xff)).toShort().toDouble()
        sum += s * s
      }
      return Math.sqrt(sum / n)
    }
  }
}
