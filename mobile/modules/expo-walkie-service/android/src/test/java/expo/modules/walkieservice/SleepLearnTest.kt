package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneOffset

class SleepLearnTest {
  private val zone = ZoneOffset.UTC
  private fun ms(t: LocalDateTime) = t.toInstant(zone).toEpochMilli()

  /** Half-hourly samples 20:00 → 12:30 for the night starting [night]; the screen is off from [bed] until [wake]. */
  private fun night(night: LocalDate, bed: Pair<Int, Int>, wake: Pair<Int, Int>, glanceAt: Pair<Int, Int>? = null, alarm: Pair<Int, Int>? = null): List<SleepSample> {
    val bedT = night.atTime(bed.first, bed.second).let { if (bed.first < 12) it.plusDays(1) else it }
    val wakeT = night.plusDays(1).atTime(wake.first, wake.second)
    val glance = glanceAt?.let { night.plusDays(1).atTime(it.first, it.second) }
    val alarmMs = alarm?.let { ms(night.plusDays(1).atTime(it.first, it.second)) }
    return generateSequence(night.atTime(20, 0)) { it.plusMinutes(30) }
      .takeWhile { it.isBefore(night.plusDays(1).atTime(13, 0)) }
      .map { t -> SleepSample(ms(t), t.isBefore(bedT) || !t.isBefore(wakeT) || t == glance, alarmMs) }
      .toList()
  }

  private val mon = LocalDate.of(2026, 11, 30)

  @Test fun nextSampleSkipsTheAfternoon() {
    assertEquals(LocalDateTime.of(2026, 12, 1, 23, 30), SleepLearn.nextSampleAt(LocalDateTime.of(2026, 12, 1, 23, 12)))
    assertEquals(LocalDateTime.of(2026, 12, 2, 0, 0), SleepLearn.nextSampleAt(LocalDateTime.of(2026, 12, 1, 23, 30)))
    assertEquals(LocalDateTime.of(2026, 12, 1, 20, 0), SleepLearn.nextSampleAt(LocalDateTime.of(2026, 12, 1, 12, 45)))
    assertEquals(LocalDateTime.of(2026, 12, 1, 20, 0), SleepLearn.nextSampleAt(LocalDateTime.of(2026, 12, 1, 15, 0)))
  }

  @Test fun aNightIsTheLongestDarkStretch() {
    val n = SleepLearn.nights(night(mon, 23 to 30, 7 to 0), zone).single()
    assertEquals(SleepLearn.toNoon(23 * 60 + 30), n.startNoon)
    assertEquals(SleepLearn.toNoon(7 * 60), n.endNoon)
  }

  @Test fun aGlanceAt3amDoesntSplitTheNight() {
    val n = SleepLearn.nights(night(mon, 0 to 0, 7 to 30, glanceAt = 3 to 0), zone).single()
    assertEquals(SleepLearn.toNoon(0), n.startNoon)
    assertEquals(SleepLearn.toNoon(7 * 60 + 30), n.endNoon)
  }

  @Test fun aLaterAlarmPushesTheEnd() {
    val n = SleepLearn.nights(night(mon, 23 to 0, 6 to 30, alarm = 7 to 15), zone).single()
    assertEquals(SleepLearn.toNoon(7 * 60 + 15), n.endNoon)
  }

  @Test fun defaultsUntilThreeWeeknights() {
    val two = (0L..1L).flatMap { night(mon.plusDays(it), 22 to 0, 6 to 0) }
    val w = SleepLearn.windows(SleepLearn.nights(two, zone), SleepWindows.DEFAULT, 30)
    assertEquals(SleepWindows.DEFAULT, w)
  }

  @Test fun learnsWithMarginsAfterTwoWeeks() {
    val nights = (0L..3L).flatMap { night(mon.plusDays(it), 22 to 0, 6 to 0) } // Mon–Thu
    val w = SleepLearn.windows(SleepLearn.nights(nights, zone), SleepWindows.DEFAULT, 30)
    assertEquals(Window(21 * 60 + 30, 6 * 60 + 30), w.weeknight)
    assertEquals(SleepWindows.DEFAULT.weekend, w.weekend)
  }

  @Test fun onlyWidensDuringTheFirstTwoWeeks() {
    val nights = (0L..3L).flatMap { night(mon.plusDays(it), 1 to 0, 9 to 0) } // late sleeper
    val w = SleepLearn.windows(SleepLearn.nights(nights, zone), SleepWindows.DEFAULT, 3)
    // Default 23:30–07:30 widened to the learned 00:30–09:30.
    assertEquals(Window(23 * 60 + 30, 9 * 60 + 30), w.weeknight)
    val later = SleepLearn.windows(SleepLearn.nights(nights, zone), SleepWindows.DEFAULT, 30)
    assertEquals(Window(30, 9 * 60 + 30), later.weeknight)
    assertTrue(inSleep(LocalDateTime.of(2026, 12, 8, 9, 0), later)) // Tue 09:00
  }

  @Test fun weekendNightsLearnSeparately() {
    val fri = LocalDate.of(2026, 12, 4)
    val nights = night(fri, 2 to 0, 11 to 0) + night(fri.plusDays(1), 2 to 0, 11 to 0)
    val w = SleepLearn.windows(SleepLearn.nights(nights, zone), SleepWindows.DEFAULT, 30)
    assertEquals(Window(90, 11 * 60), w.weekend) // 01:30–11:00 (capped at 11:00)
    assertEquals(SleepWindows.DEFAULT.weeknight, w.weeknight)
  }

  @Test fun samplesRoundTripThroughPrefs() {
    val p = Prefs(InMemoryKeyValueStore())
    p.addSleepSample(SleepSample(1_000, true, null), 0)
    p.addSleepSample(SleepSample(2_000, false, 9_000), 1_500)
    assertEquals(listOf(SleepSample(2_000, false, 9_000)), p.sleepSamples)
    assertEquals(1_000, p.sleepLearnSinceMs(5_000))
  }
}
