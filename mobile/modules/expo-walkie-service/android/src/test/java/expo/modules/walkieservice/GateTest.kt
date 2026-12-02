package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDateTime

class GateTest {
  // 2026-12-01 is a Tuesday. Fri = 4th, Sat = 5th, Sun = 6th, Mon = 7th.
  private fun at(day: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 12, day, h, m)
  private val tue1900 = at(1, 19)
  private val NOW_MS = 1_000_000L

  private fun inputs(
    now: LocalDateTime = tue1900,
    nowMs: Long = NOW_MS,
    dnd: Boolean = false,
    inCall: Boolean = false,
    otherRecording: Boolean = false,
    ringer: Ringer = Ringer.NORMAL,
    mediaVolumeZero: Boolean = false,
    faceDown: Boolean? = false,
    inPocket: Boolean? = false,
    route: Route = Route.SPEAKER,
    atHome: Boolean? = null,
    appVisible: Boolean = false,
    override: Override? = null,
    bold: Boolean = false,
    sleep: SleepWindows = SleepWindows.DEFAULT,
  ) = Inputs(now, nowMs, dnd, inCall, otherRecording, ringer, mediaVolumeZero, faceDown, inPocket,
    route, atHome, appVisible, override, bold, sleep)

  private fun assertDecision(level: Level, rule: String, d: Decision) {
    assertEquals(level, d.level)
    assertEquals(rule, d.rule)
  }

  // --- §6.1 blockers ---

  @Test fun callIsSilentEvenWithHeadphones() {
    val d = decide(inputs(route = Route.WIRED, inCall = true))
    assertDecision(Level.SILENT, "blocker:call", d)
    assertEquals(emptyList<String>(), d.caps)
  }

  @Test fun recordingIsSilent() {
    assertDecision(Level.SILENT, "blocker:recording", decide(inputs(otherRecording = true, appVisible = true)))
  }

  @Test fun dndBeatsLoudOverride() {
    val d = decide(inputs(dnd = true, override = Override.LoudOk(NOW_MS + 3_600_000)))
    assertDecision(Level.SILENT, "blocker:dnd", d)
  }

  @Test fun sleepIsSilentWithoutHeadphones() {
    assertDecision(Level.SILENT, "blocker:sleep", decide(inputs(now = at(1, 23, 45))))
  }

  @Test fun sleepBeatsAppOpenAndLoudOk() {
    val d = decide(inputs(now = at(1, 23, 45), appVisible = true, override = Override.LoudOk(NOW_MS + 1)))
    assertDecision(Level.SILENT, "blocker:sleep", d)
  }

  @Test fun sleepAllowsConfirmedHeadphones() {
    assertDecision(Level.LOUD, "headphones", decide(inputs(now = at(1, 23, 45), route = Route.BT_HEADPHONES)))
  }

  @Test fun sleepDoesNotAllowUnconfirmedHeadphones() {
    assertDecision(Level.SILENT, "blocker:sleep",
      decide(inputs(now = at(1, 23, 45), route = Route.BT_HEADPHONES_UNCONFIRMED)))
  }

  @Test fun saturdayAfterMidnightUsesWeekendWindow() {
    val s = SleepWindows.DEFAULT
    // Sun 00:30 belongs to Saturday night, which uses the weekend window (Sun 01:00–10:00).
    // The weeknight window would have said asleep; the weekend one says not yet.
    assertFalse(inSleep(at(6, 0, 30), s))
    assertDecision(Level.BUZZ, "unknown-place", decide(inputs(now = at(6, 0, 30))))
    // Sun 01:00 is in the window too, until 10:00.
    assertDecision(Level.SILENT, "blocker:sleep", decide(inputs(now = at(6, 1, 0))))
    assertTrue(inSleep(at(6, 9, 59), s))
    assertFalse(inSleep(at(6, 10, 0), s))
    // Mon 00:30 is Sunday night: weeknight window (Sun 23:30 – Mon 07:30).
    assertDecision(Level.SILENT, "blocker:sleep", decide(inputs(now = at(7, 0, 30))))
    assertTrue(inSleep(at(6, 23, 45), s))
    // Sat 23:45 is Saturday night: weekend window, which only starts Sun 01:00.
    assertFalse(inSleep(at(5, 23, 45), s))
    // Friday night is a weekend night too; Thursday night is not.
    assertFalse(inSleep(at(4, 23, 45), s))
    assertFalse(inSleep(at(5, 0, 30), s))
    assertTrue(inSleep(at(5, 9, 0), s))
    assertTrue(inSleep(at(4, 0, 30), s))
    assertTrue(inSleep(at(4, 7, 29), s))
    assertFalse(inSleep(at(4, 7, 30), s))
  }

  @Test fun saturdayAfterMidnightIsSilentWhenTheWeekendWindowCoversIt() {
    // Review focus 3 with a weekend window that starts at midnight.
    val s = SleepWindows(SleepWindows.DEFAULT.weeknight, Window(0, 9 * 60))
    assertDecision(Level.SILENT, "blocker:sleep", decide(inputs(now = at(6, 0, 30), sleep = s)))
    assertFalse(inSleep(at(5, 23, 45), s))
  }

  @Test fun minutesUntilSleepCountsToTheNextWindowStart() {
    val s = SleepWindows.DEFAULT
    assertEquals(45, minutesUntilSleep(at(1, 22, 45), s))
    assertEquals(0, minutesUntilSleep(at(1, 23, 45), s))
    // Saturday night's window starts Sun 01:00.
    assertEquals(75, minutesUntilSleep(at(5, 23, 45), s))
    // Mon 08:00: next is Monday night, 23:30.
    assertEquals(15 * 60 + 30, minutesUntilSleep(at(7, 8, 0), s))
  }

  // --- §6.2 evidence ---

  @Test fun homeAwakeIsLoud() {
    val d = decide(inputs(atHome = true))
    assertDecision(Level.LOUD, "home", d)
    assertEquals(emptyList<String>(), d.caps)
  }

  @Test fun homeCloseToSleepIsSoundIdWhenCareful() {
    assertDecision(Level.SOUND_ID, "home", decide(inputs(atHome = true, now = at(1, 22, 45))))
    assertDecision(Level.LOUD, "home", decide(inputs(atHome = true, now = at(1, 22, 45), bold = true)))
    // Exactly 60 min before is "within 60 min"; 61 min is not.
    assertDecision(Level.SOUND_ID, "home", decide(inputs(atHome = true, now = at(1, 22, 30))))
    assertDecision(Level.LOUD, "home", decide(inputs(atHome = true, now = at(1, 22, 29))))
  }

  @Test fun unknownPlaceIsBuzz() {
    assertDecision(Level.BUZZ, "unknown-place", decide(inputs(atHome = false)))
    assertDecision(Level.BUZZ, "unknown-place", decide(inputs(atHome = null)))
  }

  @Test fun unconfirmedBtHeadphonesIsSoundId() {
    assertDecision(Level.SOUND_ID, "bt:unconfirmed", decide(inputs(route = Route.BT_HEADPHONES_UNCONFIRMED)))
    // Even at home, never Loud.
    assertDecision(Level.SOUND_ID, "bt:unconfirmed",
      decide(inputs(route = Route.BT_HEADPHONES_UNCONFIRMED, atHome = true)))
  }

  @Test fun carIsSoundIdCarefulLoudBold() {
    assertDecision(Level.SOUND_ID, "bt:car", decide(inputs(route = Route.BT_CAR)))
    assertDecision(Level.LOUD, "bt:car", decide(inputs(route = Route.BT_CAR, bold = true)))
  }

  @Test fun btSpeakerIsBuzzEvenAtHome() {
    assertDecision(Level.BUZZ, "bt:speaker", decide(inputs(route = Route.BT_SPEAKER, atHome = true)))
    assertDecision(Level.BUZZ, "bt:unknown", decide(inputs(route = Route.BT_UNKNOWN, atHome = true)))
  }

  @Test fun wiredIsLoudWithNoCaps() {
    val d = decide(inputs(route = Route.WIRED, ringer = Ringer.SILENT, faceDown = null, inPocket = true))
    assertDecision(Level.LOUD, "headphones", d)
    assertEquals(emptyList<String>(), d.caps)
  }

  // --- §6.1 caps ---

  @Test fun ringerVibrateAtHomeCapsToBuzz() {
    val d = decide(inputs(atHome = true, ringer = Ringer.VIBRATE, now = at(1, 20, 0)))
    assertDecision(Level.BUZZ, "home", d)
    assertEquals(listOf("ringer"), d.caps)
  }

  @Test fun loudOkLiftsRingerButNotMediaMuted() {
    val ok = Override.LoudOk(NOW_MS + 3_600_000)
    val lifted = decide(inputs(override = ok, ringer = Ringer.VIBRATE))
    assertDecision(Level.LOUD, "override:loud", lifted)
    assertEquals(emptyList<String>(), lifted.caps)
    val muted = decide(inputs(override = ok, mediaVolumeZero = true))
    assertDecision(Level.BUZZ, "override:loud", muted)
    assertEquals(listOf("media-muted"), muted.caps)
  }

  @Test fun loudOkLiftsFaceDownPocketAndUnknownSensors() {
    val ok = Override.LoudOk(NOW_MS + 3_600_000)
    assertEquals(Level.LOUD, decide(inputs(override = ok, faceDown = true, inPocket = true)).level)
    assertEquals(Level.LOUD, decide(inputs(override = ok, faceDown = null, inPocket = null)).level)
  }

  @Test fun expiredLoudOkIsIgnored() {
    val d = decide(inputs(override = Override.LoudOk(NOW_MS - 1)))
    assertDecision(Level.BUZZ, "unknown-place", d)
    // ...and an expired LoudOk does not lift the ringer cap either.
    val home = decide(inputs(override = Override.LoudOk(NOW_MS - 1), atHome = true, ringer = Ringer.VIBRATE))
    assertDecision(Level.BUZZ, "home", home)
    assertEquals(listOf("ringer"), home.caps)
  }

  @Test fun quietOverrideBeatsEvidenceUntilItExpires() {
    assertDecision(Level.BUZZ, "override:quiet", decide(inputs(override = Override.Quiet(NOW_MS + 1), atHome = true)))
    assertDecision(Level.BUZZ, "override:quiet", decide(inputs(override = Override.Quiet(NOW_MS + 1), appVisible = true)))
    assertDecision(Level.LOUD, "home", decide(inputs(override = Override.Quiet(NOW_MS - 1), atHome = true)))
  }

  @Test fun quietUntilHomeExpiresAtHome() {
    assertDecision(Level.LOUD, "home", decide(inputs(override = Override.QuietUntilHome, atHome = true)))
    assertDecision(Level.BUZZ, "override:quiet", decide(inputs(override = Override.QuietUntilHome, atHome = false)))
    assertDecision(Level.BUZZ, "override:quiet",
      decide(inputs(override = Override.QuietUntilHome, atHome = null, route = Route.BT_CAR, bold = true)))
  }

  @Test fun appOpenIsLoudButRingerStillCaps() {
    assertDecision(Level.LOUD, "app-open", decide(inputs(appVisible = true)))
    val d = decide(inputs(appVisible = true, ringer = Ringer.SILENT))
    assertDecision(Level.BUZZ, "app-open", d)
    assertEquals(listOf("ringer"), d.caps)
  }

  @Test fun appOpenIgnoresFaceDownPocketAndUnknownSensors() {
    assertEquals(Level.LOUD, decide(inputs(appVisible = true, faceDown = true, inPocket = true)).level)
    assertEquals(Level.LOUD, decide(inputs(appVisible = true, faceDown = null, inPocket = null)).level)
  }

  @Test fun faceDownCapsToBuzz() {
    val d = decide(inputs(atHome = true, faceDown = true))
    assertDecision(Level.BUZZ, "home", d)
    assertEquals(listOf("face-down"), d.caps)
  }

  @Test fun pocketCapsToBuzz() {
    val d = decide(inputs(atHome = true, inPocket = true))
    assertDecision(Level.BUZZ, "home", d)
    assertEquals(listOf("pocket"), d.caps)
  }

  @Test fun mediaMutedCapsToBuzz() {
    val d = decide(inputs(atHome = true, mediaVolumeZero = true))
    assertDecision(Level.BUZZ, "home", d)
    assertEquals(listOf("media-muted"), d.caps)
  }

  @Test fun unknownSensorsCapAtSoundId() {
    val d = decide(inputs(atHome = true, faceDown = null))
    assertDecision(Level.SOUND_ID, "home", d)
    assertEquals(listOf("sensors-unknown"), d.caps)
    assertEquals(Level.SOUND_ID, decide(inputs(atHome = true, inPocket = null)).level)
    assertEquals(Level.SOUND_ID, decide(inputs(route = Route.BT_CAR, bold = true, faceDown = null, inPocket = null)).level)
  }

  @Test fun capsListOnlyThoseThatLowered() {
    // Ringer brings it to Buzz; unknown sensors (at most Sound ID) changes nothing further.
    val d = decide(inputs(atHome = true, ringer = Ringer.VIBRATE, faceDown = null))
    assertDecision(Level.BUZZ, "home", d)
    assertEquals(listOf("ringer"), d.caps)
    // Already Buzz from the evidence: nothing to cap.
    assertEquals(emptyList<String>(), decide(inputs(ringer = Ringer.VIBRATE)).caps)
  }

  @Test fun levelOrderSupportsMinOf() {
    assertTrue(Level.SILENT < Level.BUZZ && Level.BUZZ < Level.SOUND_ID && Level.SOUND_ID < Level.LOUD)
  }

  // --- review fixes ---

  @Test fun quietOverrideBeatsHeadphones() {
    for (r in listOf(Route.WIRED, Route.BT_HEADPHONES)) {
      assertDecision(Level.BUZZ, "override:quiet", decide(inputs(route = r, override = Override.Quiet(NOW_MS + 1))))
      assertDecision(Level.BUZZ, "override:quiet", decide(inputs(route = r, override = Override.QuietUntilHome, atHome = false)))
      // QuietUntilHome has ended once home: headphones are Loud again.
      assertDecision(Level.LOUD, "headphones", decide(inputs(route = r, override = Override.QuietUntilHome, atHome = true)))
      // An expired Quiet doesn't count.
      assertDecision(Level.LOUD, "headphones", decide(inputs(route = r, override = Override.Quiet(NOW_MS - 1))))
    }
    // Blockers still win over Quiet.
    assertDecision(Level.SILENT, "blocker:call",
      decide(inputs(route = Route.WIRED, inCall = true, override = Override.Quiet(NOW_MS + 1))))
  }

  @Test fun appOpenDoesNotLiftBluetoothSpeakerOrUnconfirmed() {
    assertDecision(Level.SOUND_ID, "bt:unconfirmed", decide(inputs(appVisible = true, route = Route.BT_HEADPHONES_UNCONFIRMED)))
    assertDecision(Level.BUZZ, "bt:speaker", decide(inputs(appVisible = true, route = Route.BT_SPEAKER)))
    assertDecision(Level.BUZZ, "bt:unknown", decide(inputs(appVisible = true, route = Route.BT_UNKNOWN)))
    assertDecision(Level.SOUND_ID, "bt:car", decide(inputs(appVisible = true, route = Route.BT_CAR)))
    assertDecision(Level.LOUD, "bt:car", decide(inputs(appVisible = true, route = Route.BT_CAR, bold = true)))
    assertDecision(Level.LOUD, "app-open", decide(inputs(appVisible = true, route = Route.SPEAKER)))
    // LoudOk still sits above the Bluetooth rules.
    assertDecision(Level.LOUD, "override:loud",
      decide(inputs(route = Route.BT_SPEAKER, override = Override.LoudOk(NOW_MS + 1))))
  }

  @Test fun headphonesWithMediaMutedIsBuzz() {
    for (r in listOf(Route.WIRED, Route.BT_HEADPHONES)) {
      val d = decide(inputs(route = r, mediaVolumeZero = true))
      assertDecision(Level.BUZZ, "headphones", d)
      assertEquals(listOf("media-muted"), d.caps)
    }
  }

  @Test fun zeroLengthWindowFallsBackToDefault() {
    val s = SleepWindows(Window(0, 0), SleepWindows.DEFAULT.weekend)
    assertDecision(Level.SILENT, "blocker:sleep", decide(inputs(now = at(1, 3, 0), atHome = true, sleep = s)))
    assertEquals(45, minutesUntilSleep(at(1, 22, 45), s))
    val w = SleepWindows(SleepWindows.DEFAULT.weeknight, Window(120, 120))
    assertTrue(inSleep(at(6, 1, 0), w))
    assertFalse(inSleep(at(6, 0, 30), w))
  }

  @Test fun appOpenStillCapsMediaMuted() {
    val d = decide(inputs(appVisible = true, mediaVolumeZero = true))
    assertDecision(Level.BUZZ, "app-open", d)
    assertEquals(listOf("media-muted"), d.caps)
  }

  @Test fun quietExpiresExactlyAtUntil() {
    assertDecision(Level.LOUD, "home", decide(inputs(atHome = true, override = Override.Quiet(NOW_MS))))
    assertDecision(Level.BUZZ, "override:quiet", decide(inputs(atHome = true, override = Override.Quiet(NOW_MS + 1))))
  }

  /** Sound IDs spec §5.4: a missed message at home on vibrate buzzes, it doesn't sound. */
  @Test fun missedVibrateBuzzes() {
    assertEquals(Level.BUZZ, missedLevel(decide(inputs(atHome = true, ringer = Ringer.VIBRATE, now = at(1, 20, 0)))))
    assertEquals(Level.SOUND_ID, missedLevel(decide(inputs(atHome = true, now = at(1, 20, 0)))))
  }
}
