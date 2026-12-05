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

  @Test fun debugBuildForcesLoudAndKeepsTheRealDecisionInTheRule() {
    val d = debugAlwaysLoud(silent, night, debuggable = true)
    assertEquals(Level.LOUD, d.level)
    assertTrue(d.rule, d.rule.startsWith("debug:always-loud"))
    assertTrue(d.rule, d.rule.contains("SILENT blocker:dnd"))
  }

  @Test fun releaseBuildIsUnchanged() {
    assertSame(silent, debugAlwaysLoud(silent, night, debuggable = false))
  }

  @Test fun callsAndOtherRecordingsStillBlock() {
    val call = Decision(Level.SILENT, "blocker:call", emptyList())
    assertSame(call, debugAlwaysLoud(call, night.copy(inCall = true), debuggable = true))
    val rec = Decision(Level.SILENT, "blocker:recording", emptyList())
    assertSame(rec, debugAlwaysLoud(rec, night.copy(otherRecording = true), debuggable = true))
  }

  @Test fun failedReadStaysHeld() {
    val err = Decision(Level.SILENT, "error:read", emptyList())
    assertSame(err, debugAlwaysLoud(err, null, debuggable = true))
  }

  @Test fun alreadyLoudIsUnchanged() {
    val loud = Decision(Level.LOUD, "headphones", emptyList())
    assertSame(loud, debugAlwaysLoud(loud, night, debuggable = true))
  }
}
