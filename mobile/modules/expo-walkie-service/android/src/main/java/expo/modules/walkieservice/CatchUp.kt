package expo.modules.walkieservice

/**
 * Playback speed policy for catching up to live (spec A4). A cold-wake listener starts behind the speaker;
 * while the backlog is large we play slightly faster (pitch preserved) until it's small again.
 * Hysteresis: speed up above [startAboveMs], keep going until below [stopBelowMs].
 */
class CatchUp(
  private val maxSpeed: Float = 1.1f,
  private val startAboveMs: Long = 200,
  private val stopBelowMs: Long = 60,
) {
  private var speeding = false

  fun speedFor(backlogMs: Long): Float {
    if (!speeding && backlogMs > startAboveMs) speeding = true
    else if (speeding && backlogMs < stopBelowMs) speeding = false
    return if (speeding) maxSpeed else 1.0f
  }
}
