package expo.modules.walkieservice

import android.app.NotificationManager
import android.content.Context
import android.media.AudioManager

// When a sound ID may play in the app (sound IDs spec §5.3). "maker" is the user asking to hear one, so only
// the hard blockers stop it. The moments (a friend arrives, is added, is tapped) also stay quiet when the phone
// is on silent or vibrate, when Talkie isn't on screen, while something else plays or records, and a friend's
// arrive sound plays at most once per 10 minutes.

const val ARRIVE_SOUND_WINDOW_MS = 10 * 60_000L

data class MomentState(
  val appVisible: Boolean,
  val ringer: Ringer,
  /** A safety blocker (spec §6.1): a call, another app recording, or Do Not Disturb. */
  val blocked: Boolean,
  /** A message playing, a talk being sent, or a live stretch. */
  val busy: Boolean,
  val nowMs: Long,
  val lastArriveMs: Long,
)

fun shouldPlayMoment(moment: String, s: MomentState): Boolean {
  if (s.blocked) return false
  if (moment == "maker") return true
  if (!s.appVisible || s.ringer != Ringer.NORMAL || s.busy) return false
  return when (moment) {
    "arrive" -> s.nowMs - s.lastArriveMs >= ARRIVE_SOUND_WINDOW_MS
    "added", "tap" -> true
    else -> false
  }
}

object SoundMoments {
  /** The state now, from cheap system reads only (no sensors, no network). Unknown reads count as quiet. */
  fun read(ctx: Context, prefs: Prefs, friendId: String?): MomentState {
    val am = ctx.getSystemService(AudioManager::class.java)
    val nm = ctx.getSystemService(NotificationManager::class.java)
    fun <T> safe(quiet: T, f: () -> T): T = try { f() } catch (e: Exception) { quiet }
    val blocked = safe(true) { isDnd(nm.currentInterruptionFilter) } ||
      safe(true) { isInCall(am.mode) && !LiveAudio.active } ||
      safe(true) { otherRecording(am.activeRecordingConfigurations.map { it.clientAudioSessionId }, OwnRecording.snapshot()) }
    return MomentState(
      appVisible = AppVisibility.foreground,
      ringer = safe(Ringer.SILENT) { ringerFrom(am.ringerMode) },
      blocked = blocked,
      busy = WalkieService.isBusy() || LiveAudio.active || OwnRecording.snapshot().isNotEmpty(),
      nowMs = System.currentTimeMillis(),
      lastArriveMs = friendId?.let(prefs::lastArriveSoundMs) ?: 0L,
    )
  }
}
