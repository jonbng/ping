package expo.modules.walkieservice

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SoundMomentsTest {
  private val ok = MomentState(appVisible = true, ringer = Ringer.NORMAL, blocked = false, busy = false, nowMs = 1_000_000_000L, lastArriveMs = 0L)

  @Test fun everyMomentPlaysWhenAllIsQuiet() {
    for (m in listOf("maker", "arrive", "added", "tap")) assertTrue(m, shouldPlayMoment(m, ok))
    assertFalse(shouldPlayMoment("ringtone", ok))
  }

  @Test fun arriveOncePerTenMinutes() {
    val now = ok.nowMs
    assertFalse(shouldPlayMoment("arrive", ok.copy(lastArriveMs = now - 60_000)))
    assertFalse(shouldPlayMoment("arrive", ok.copy(lastArriveMs = now - ARRIVE_SOUND_WINDOW_MS + 1)))
    assertTrue(shouldPlayMoment("arrive", ok.copy(lastArriveMs = now - ARRIVE_SOUND_WINDOW_MS)))
    // The window is only for arrivals.
    assertTrue(shouldPlayMoment("tap", ok.copy(lastArriveMs = now - 60_000)))
  }

  @Test fun vibrateSilencesMomentsNotMaker() {
    for (r in listOf(Ringer.VIBRATE, Ringer.SILENT)) {
      assertTrue(shouldPlayMoment("maker", ok.copy(ringer = r)))
      for (m in listOf("arrive", "added", "tap")) assertFalse("$m $r", shouldPlayMoment(m, ok.copy(ringer = r)))
    }
  }

  @Test fun blockerSilencesMaker() {
    for (m in listOf("maker", "arrive", "added", "tap")) assertFalse(m, shouldPlayMoment(m, ok.copy(blocked = true)))
  }

  @Test fun busySilencesTapAndAdded() {
    for (m in listOf("arrive", "added", "tap")) assertFalse(m, shouldPlayMoment(m, ok.copy(busy = true)))
    assertTrue(shouldPlayMoment("maker", ok.copy(busy = true)))
  }

  @Test fun invisibleAppSilencesAllButMaker() {
    for (m in listOf("arrive", "added", "tap")) assertFalse(m, shouldPlayMoment(m, ok.copy(appVisible = false)))
  }
}
