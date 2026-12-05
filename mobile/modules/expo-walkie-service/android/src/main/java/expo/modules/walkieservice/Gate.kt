package expo.modules.walkieservice

import java.time.DayOfWeek
import java.time.Duration
import java.time.LocalDate
import java.time.LocalDateTime

// The playback gate (spec §6.1–§6.2): picks how loud an incoming message may be.
// Pure Kotlin so it can be tested as a table. Loud needs positive evidence; a missing or
// unknown signal never raises the level.

/** Ordered quietest first: the caps use minOf. */
enum class Level { SILENT, BUZZ, SOUND_ID, LOUD }

enum class Route { SPEAKER, WIRED, BT_HEADPHONES, BT_HEADPHONES_UNCONFIRMED, BT_CAR, BT_SPEAKER, BT_UNKNOWN }

enum class Ringer { NORMAL, VIBRATE, SILENT }

/** Minutes since midnight. start > end crosses midnight. A window that doesn't cross midnight
 *  and starts before noon (e.g. 01:00–10:00) belongs to the morning after the night it's for. */
data class Window(val startMin: Int, val endMin: Int)

data class SleepWindows(val weeknight: Window, val weekend: Window) {
  companion object {
    val DEFAULT = SleepWindows(Window(23 * 60 + 30, 7 * 60 + 30), Window(60, 10 * 60))
  }
}

sealed class Override {
  data class LoudOk(val untilMs: Long) : Override()
  data class Quiet(val untilMs: Long) : Override()
  object QuietUntilHome : Override()
}

data class Inputs(
  val now: LocalDateTime,
  val nowMs: Long,
  val dnd: Boolean,
  val inCall: Boolean,
  val otherRecording: Boolean,
  val ringer: Ringer,
  val mediaVolumeZero: Boolean,
  val faceDown: Boolean?,
  val inPocket: Boolean?,
  val route: Route,
  val atHome: Boolean?,
  val appVisible: Boolean,
  val override: Override?,
  val bold: Boolean,
  val sleep: SleepWindows,
)

data class Decision(val level: Level, val rule: String, val caps: List<String>)

private val HEADPHONES = setOf(Route.WIRED, Route.BT_HEADPHONES)
private const val CLOSE_TO_SLEEP_MIN = 60

fun decide(i: Inputs): Decision {
  // §6.1 blockers.
  if (i.inCall) return Decision(Level.SILENT, "blocker:call", emptyList())
  if (i.otherRecording) return Decision(Level.SILENT, "blocker:recording", emptyList())
  if (i.dnd) return Decision(Level.SILENT, "blocker:dnd", emptyList())
  val headphones = i.route in HEADPHONES
  if (!headphones && inSleep(i.now, i.sleep)) return Decision(Level.SILENT, "blocker:sleep", emptyList())
  // The user asked for quiet: that beats even headphones.
  val ov = activeOverride(i)
  if (ov is Override.Quiet || ov is Override.QuietUntilHome) return Decision(Level.BUZZ, "override:quiet", emptyList())
  // With confirmed headphones only a muted media volume still caps (Talkie never raises it from 0).
  if (headphones) {
    return if (i.mediaVolumeZero) Decision(Level.BUZZ, "headphones", listOf("media-muted"))
    else Decision(Level.LOUD, "headphones", emptyList())
  }

  // §6.2 evidence, first match wins. App open doesn't lift a Bluetooth route.
  val loudOk = ov is Override.LoudOk
  val (start, rule) = when {
    loudOk -> Level.LOUD to "override:loud"
    i.route == Route.BT_HEADPHONES_UNCONFIRMED -> Level.SOUND_ID to "bt:unconfirmed"
    i.route == Route.BT_CAR -> (if (i.bold) Level.LOUD else Level.SOUND_ID) to "bt:car"
    i.route == Route.BT_SPEAKER -> Level.BUZZ to "bt:speaker"
    i.route == Route.BT_UNKNOWN -> Level.BUZZ to "bt:unknown"
    i.appVisible -> Level.LOUD to "app-open"
    i.atHome == true ->
      (if (i.bold || minutesUntilSleep(i.now, i.sleep) > CLOSE_TO_SLEEP_MIN) Level.LOUD else Level.SOUND_ID) to "home"
    else -> Level.BUZZ to "unknown-place"
  }

  // §6.1 caps. A cap is listed only when it actually lowered the level.
  var level = start
  val caps = mutableListOf<String>()
  fun cap(max: Level, name: String) {
    if (level > max) { level = max; caps += name }
  }
  if (i.ringer != Ringer.NORMAL && !loudOk) cap(Level.BUZZ, "ringer")
  if (i.faceDown == true && !loudOk && !i.appVisible) cap(Level.BUZZ, "face-down")
  if (i.inPocket == true && !loudOk && !i.appVisible) cap(Level.BUZZ, "pocket")
  if (i.mediaVolumeZero) cap(Level.BUZZ, "media-muted")
  if ((i.faceDown == null || i.inPocket == null) && !loudOk && !i.appVisible) cap(Level.SOUND_ID, "sensors-unknown")
  return Decision(level, rule, caps)
}

/** The override still in force, or null. QuietUntilHome ends once we're known to be home. */
private fun activeOverride(i: Inputs): Override? = when (val o = i.override) {
  is Override.LoudOk -> o.takeIf { i.nowMs < it.untilMs }
  is Override.Quiet -> o.takeIf { i.nowMs < it.untilMs }
  Override.QuietUntilHome -> o.takeIf { i.atHome != true }
  null -> null
}

fun inSleep(now: LocalDateTime, s: SleepWindows): Boolean {
  val d = now.toLocalDate()
  return listOf(d.minusDays(1), d).any { night ->
    val (start, end) = sleepInterval(night, s)
    !now.isBefore(start) && now.isBefore(end)
  }
}

/** Minutes until the next sleep window starts; 0 while inside one. */
fun minutesUntilSleep(now: LocalDateTime, s: SleepWindows): Int {
  if (inSleep(now, s)) return 0
  val d = now.toLocalDate()
  val next = (0L..7L).asSequence()
    .map { sleepInterval(d.minusDays(1).plusDays(it), s).first }
    .filter { !it.isBefore(now) }
    .min()
  return Duration.between(now, next).toMinutes().toInt()
}

/** A night belongs to the evening it starts on; Friday and Saturday nights use the weekend window.
 *  A zero-length window is invalid data, not "no sleep": the matching default window is used.
 *  Returns [start, end) as absolute times. */
internal fun sleepInterval(night: LocalDate, s: SleepWindows): Pair<LocalDateTime, LocalDateTime> {
  val weekend = night.dayOfWeek == DayOfWeek.FRIDAY || night.dayOfWeek == DayOfWeek.SATURDAY
  val set = if (weekend) s.weekend else s.weeknight
  val w = if (set.startMin != set.endMin) set
    else if (weekend) SleepWindows.DEFAULT.weekend else SleepWindows.DEFAULT.weeknight
  val startDay = when {
    w.startMin > w.endMin -> night               // crosses midnight: evening → next morning
    w.startMin >= 12 * 60 -> night               // evening-only window
    else -> night.plusDays(1)                    // after-midnight window, e.g. 01:00–10:00
  }
  val endDay = if (w.startMin > w.endMin) startDay.plusDays(1) else startDay
  return at(startDay, w.startMin) to at(endDay, w.endMin)
}

private fun at(day: LocalDate, min: Int): LocalDateTime = day.atStartOfDay().plusMinutes(min.toLong())
