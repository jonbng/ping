package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDateTime

class DebugAlwaysLoudTest {
  private val night = Inputs(
    now = LocalDateTime.of(2026, 12, 2, 2, 0),
    nowMs = 1_000_000L,
    dnd = true,
    inCall = false,
    otherRecording = false,
    ringer = Ringer.SILENT,
    mediaVolumeZero = false,
    faceDown = true,
    inPocket = false,
    route = Route.SPEAKER,
    atHome = null,
    appVisible = false,
    override = null,
    bold = false,
    sleep = SleepWindows.DEFAULT,
  )
  private val silent = Decision(Level.SILENT, "blocker:dnd", emptyList())

  @Test fun settingOnForcesLoudAndKeepsTheRealDecisionInTheRule() {
    val d = debugAlwaysLoud(silent, night, on = true)
    assertEquals(Level.LOUD, d.level)
    assertTrue(d.rule, d.rule.startsWith("debug:always-loud"))
    assertTrue(d.rule, d.rule.contains("SILENT blocker:dnd"))
  }

  @Test fun settingOffIsUnchanged() {
    assertSame(silent, debugAlwaysLoud(silent, night, on = false))
  }

  @Test fun callsAndOtherRecordingsStillBlock() {
    val call = Decision(Level.SILENT, "blocker:call", emptyList())
    assertSame(call, debugAlwaysLoud(call, night.copy(inCall = true), on = true))
    val rec = Decision(Level.SILENT, "blocker:recording", emptyList())
    assertSame(rec, debugAlwaysLoud(rec, night.copy(otherRecording = true), on = true))
  }

  @Test fun failedReadStaysHeld() {
    val err = Decision(Level.SILENT, "error:read", emptyList())
    assertSame(err, debugAlwaysLoud(err, null, on = true))
  }

  @Test fun alreadyLoudIsUnchanged() {
    val loud = Decision(Level.LOUD, "headphones", emptyList())
    assertSame(loud, debugAlwaysLoud(loud, night, on = true))
  }
}
