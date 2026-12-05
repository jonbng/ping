package expo.modules.walkieservice

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.temporal.ChronoUnit

// The sleep window, learned instead of asked (playback safety spec §6.3, revised 2026-12-05).
// No permission needed: an inexact alarm samples the phone every half hour between 20:00 and 13:00 —
// is the screen on, and when is the next alarm clock set for. A night's sleep is the longest stretch with
// the screen off (≥ 4 h); bedtime is where it starts, waking where it ends (or the alarm, if later).
// Until enough nights are seen, the defaults stay; during the first two weeks the learned window only ever
// widens the default one. A window set by hand (setSleep) is never overwritten.

/** One look at the phone. [alarmMs] is the next alarm clock at that moment, if any. */
data class SleepSample(val atMs: Long, val screenOn: Boolean, val alarmMs: Long?)

/** A night seen in the samples, in minutes since the noon before it (so a night never wraps). */
data class SeenNight(val night: LocalDate, val startNoon: Int, val endNoon: Int)

object SleepLearn {
  const val KEEP_DAYS = 21L
  private const val STEP = 30
  private const val FIRST_HOUR = 20 // sampling runs 20:00 → 13:00
  private const val LAST_HOUR = 13
  private const val MIN_SLEEP_MIN = 4 * 60
  private const val MAX_SLEEP_MIN = 14 * 60
  private const val MARGIN = 30
  private const val WIDEN_ONLY_DAYS = 14L
  private const val WEEKNIGHTS_NEEDED = 3
  private const val WEEKEND_NIGHTS_NEEDED = 2
  /** A lone screen-on sample in the dead of night (01:00–05:00) is a glance, not waking up. */
  private val GLANCE_NOON = (13 * 60)..(17 * 60)

  fun toNoon(clockMin: Int) = (clockMin + 720) % 1440
  fun fromNoon(noonMin: Int) = ((noonMin % 1440) + 720) % 1440

  /** The next sample: the next half hour strictly after [now], skipping 13:00–20:00. */
  fun nextSampleAt(now: LocalDateTime): LocalDateTime {
    val t = now.truncatedTo(ChronoUnit.MINUTES)
    val c = t.minusMinutes((t.minute % STEP).toLong()).plusMinutes(STEP.toLong())
    return if (c.hour in LAST_HOUR until FIRST_HOUR) c.toLocalDate().atTime(FIRST_HOUR, 0) else c
  }

  /** The night a moment belongs to: the evening it started on (noon to noon). */
  fun nightOf(t: LocalDateTime): LocalDate = t.minusHours(12).toLocalDate()

  private fun noonMin(t: LocalDateTime, night: LocalDate): Int =
    ChronoUnit.MINUTES.between(night.atTime(12, 0), t).toInt()

  fun nights(samples: List<SleepSample>, zone: ZoneId): List<SeenNight> {
    fun local(ms: Long) = LocalDateTime.ofInstant(Instant.ofEpochMilli(ms), zone)
    return samples.sortedBy { it.atMs }.groupBy { nightOf(local(it.atMs)) }.mapNotNull { (night, s) ->
      seenNight(night, s.map { noonMin(local(it.atMs), night) to it }, zone)
    }.sortedBy { it.night }
  }

  private fun seenNight(night: LocalDate, s: List<Pair<Int, SleepSample>>, zone: ZoneId): SeenNight? {
    // On/off per sample, with lone night-time glances folded into the dark around them.
    val on = s.mapIndexed { i, (m, x) ->
      x.screenOn && !(m in GLANCE_NOON && i > 0 && i < s.lastIndex && !s[i - 1].second.screenOn && !s[i + 1].second.screenOn)
    }
    // Off runs that start after a sample with the screen on (so we know roughly when it went dark).
    var best: Pair<Int, Int?>? = null // (start, end or null = ran off the end)
    var i = 1
    while (i < s.size) {
      if (on[i - 1] && !on[i]) {
        var j = i
        while (j < s.size && !on[j]) j++
        val start = s[i].first
        val end = if (j < s.size) s[j].first else null
        val len = (end ?: s.last().first) - start
        val bestLen = best?.let { (it.second ?: s.last().first) - it.first } ?: -1
        if (len > bestLen) best = start to end
        i = j
      } else i++
    }
    val (start, seenEnd) = best ?: return null
    // The alarm set for that morning, as last seen before 03:00.
    val alarm = s.lastOrNull { (m, x) -> m < 15 * 60 && x.alarmMs != null }?.second?.alarmMs
      ?.let { noonMin(LocalDateTime.ofInstant(Instant.ofEpochMilli(it), zone), night) }
      ?.takeIf { it in (15 * 60)..(25 * 60) } // 03:00–13:00 that morning
    val end = listOfNotNull(seenEnd, alarm).maxOrNull() ?: return null
    if (end - start !in MIN_SLEEP_MIN..MAX_SLEEP_MIN) return null
    return SeenNight(night, start, end)
  }

  private fun isWeekend(night: LocalDate) = night.dayOfWeek == DayOfWeek.FRIDAY || night.dayOfWeek == DayOfWeek.SATURDAY

  /** The window to use: learned where there are enough nights, else [base]; widen-only while [daysLearning] < 14. */
  fun windows(nights: List<SeenNight>, base: SleepWindows, daysLearning: Long): SleepWindows {
    fun pick(weekend: Boolean, need: Int, keep: Int, b: Window): Window {
      val ns = nights.filter { isWeekend(it.night) == weekend }.takeLast(keep)
      if (ns.size < need) return b
      var start = (median(ns.map { it.startNoon }) / STEP) * STEP - MARGIN
      var end = ceilStep(median(ns.map { it.endNoon })) + MARGIN
      start = start.coerceIn(6 * 60, 18 * 60)            // 18:00 … 06:00
      end = end.coerceIn(start + MIN_SLEEP_MIN, minOf(start + MAX_SLEEP_MIN, 23 * 60)) // … 11:00
      if (daysLearning < WIDEN_ONLY_DAYS) {
        start = minOf(start, toNoon(b.startMin))
        end = maxOf(end, toNoon(b.endMin).let { if (it <= toNoon(b.startMin)) it + 1440 else it })
      }
      return Window(fromNoon(start), fromNoon(end))
    }
    return SleepWindows(
      weeknight = pick(false, WEEKNIGHTS_NEEDED, 8, base.weeknight),
      weekend = pick(true, WEEKEND_NIGHTS_NEEDED, 4, base.weekend),
    )
  }

  private fun median(xs: List<Int>): Int = xs.sorted().let { if (it.size % 2 == 1) it[it.size / 2] else (it[it.size / 2 - 1] + it[it.size / 2]) / 2 }
  private fun ceilStep(x: Int) = ((x + STEP - 1) / STEP) * STEP
}

object SleepLearner {
  fun schedule(ctx: Context) {
    val pi = PendingIntent.getBroadcast(
      ctx, 0, Intent(ctx, SleepSampleReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val at = SleepLearn.nextSampleAt(LocalDateTime.now())
    val atMs = at.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
    // Inexact is fine (half-hour resolution) and needs no exact-alarm permission.
    ctx.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi)
  }

  /** Takes one sample, then re-learns the window (unless it was set by hand). */
  fun sample(ctx: Context) {
    val prefs = Prefs.of(ctx)
    val nowMs = System.currentTimeMillis()
    val screenOn = ctx.getSystemService(PowerManager::class.java)?.isInteractive ?: return
    val alarmMs = try { ctx.getSystemService(AlarmManager::class.java).nextAlarmClock?.triggerTime } catch (_: Exception) { null }
    prefs.addSleepSample(SleepSample(nowMs, screenOn, alarmMs), nowMs - SleepLearn.KEEP_DAYS * 86_400_000L)
    if (prefs.sleepManual) return
    val zone = ZoneId.systemDefault()
    val days = (nowMs - prefs.sleepLearnSinceMs(nowMs)) / 86_400_000L
    val learned = SleepLearn.windows(SleepLearn.nights(prefs.sleepSamples, zone), SleepWindows.DEFAULT, days)
    if (learned != prefs.sleep) {
      prefs.sleep = learned
      WalkieLog.i("sleep", "learned window: $learned")
      try { NightCheck.schedule(ctx) } catch (e: Exception) { WalkieLog.i("sleep", "night check reschedule failed: ${e.message}") }
    }
  }
}

class SleepSampleReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    WalkieLog.init(ctx)
    try { SleepLearner.schedule(ctx) } catch (e: Exception) { WalkieLog.i("sleep", "reschedule failed: ${e.message}") }
    try { SleepLearner.sample(ctx) } catch (e: Exception) { WalkieLog.i("sleep", "sample failed: ${e.message}") }
  }
}
