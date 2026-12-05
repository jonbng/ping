package expo.modules.walkieservice

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.time.LocalDateTime

class DecisionLogTest {
  private val inputs = Inputs(
    now = LocalDateTime.of(2026, 12, 1, 19, 0),
    nowMs = 1_000_000L,
    dnd = false,
    inCall = false,
    otherRecording = false,
    ringer = Ringer.VIBRATE,
    mediaVolumeZero = false,
    faceDown = null,
    inPocket = false,
    route = Route.SPEAKER,
    atHome = true,
    appVisible = false,
    override = Override.Quiet(2_000_000L),
    bold = true,
    sleep = SleepWindows.DEFAULT,
  )

  @Test fun decisionJsonHasEveryInputAndTheRule() {
    val d = Decision(Level.BUZZ, "home", listOf("ringer"))
    val j = decisionJson("m1", inputs, d, readMs = 42)
    assertEquals("m1", j.getString("msgId"))
    assertEquals("2026-12-01T19:00", j.getString("now"))
    assertEquals(1_000_000L, j.getLong("nowMs"))
    assertFalse(j.getBoolean("dnd"))
    assertFalse(j.getBoolean("inCall"))
    assertFalse(j.getBoolean("otherRecording"))
    assertEquals("VIBRATE", j.getString("ringer"))
    assertFalse(j.getBoolean("mediaVolumeZero"))
    assertTrue(j.has("faceDown") && j.isNull("faceDown")) // unknown is recorded as null, not left out
    assertFalse(j.getBoolean("inPocket"))
    assertEquals("SPEAKER", j.getString("route"))
    assertTrue(j.getBoolean("atHome"))
    assertFalse(j.getBoolean("appVisible"))
    val ov = j.getJSONObject("override")
    assertEquals("quiet", ov.getString("kind"))
    assertEquals(2_000_000L, ov.getLong("untilMs"))
    assertTrue(j.getBoolean("bold"))
    val sleep = j.getJSONObject("sleep")
    assertEquals(23 * 60 + 30, sleep.getJSONObject("weeknight").getInt("startMin"))
    assertEquals(10 * 60, sleep.getJSONObject("weekend").getInt("endMin"))
    assertEquals("BUZZ", j.getString("level"))
    assertEquals("home", j.getString("rule"))
    assertEquals(listOf("ringer"), (0 until j.getJSONArray("caps").length()).map { j.getJSONArray("caps").getString(it) })
    assertEquals(42L, j.getLong("readMs"))
    assertFalse(j.has("heldReason"))
    // Every Inputs property is in the record (catches a field added to Inputs but not to the log).
    for (name in listOf("now", "nowMs", "dnd", "inCall", "otherRecording", "ringer", "mediaVolumeZero", "faceDown",
      "inPocket", "route", "atHome", "appVisible", "override", "bold", "sleep",
      // The raw readings behind them (null here: no ReadDetail passed).
      "z", "proximity", "lux", "outputs", "mediaOnly", "atHomeSource", "geofenceAgeMs")) assertTrue(name, j.has(name))
    assertEquals(15, Inputs::class.java.declaredFields.count { !java.lang.reflect.Modifier.isStatic(it.modifiers) })
  }

  @Test fun decisionJsonHasTheRawReadings() {
    val detail = ReadDetail(
      z = -9.5f, proximity = 0f, lux = 3.5f,
      outputs = listOf(OutDev(8, "AA:BB", BtKind.HEADPHONES, true), OutDev(2)),
      mediaOnly = true, atHomeSource = "geofence", geofenceAgeMs = 60_000L,
    )
    val j = decisionJson("m1", inputs, Decision(Level.BUZZ, "home", emptyList()), 10, detail = detail)
    assertEquals(-9.5, j.getDouble("z"), 0.001)
    assertEquals(0.0, j.getDouble("proximity"), 0.001)
    assertEquals(3.5, j.getDouble("lux"), 0.001)
    val outs = j.getJSONArray("outputs")
    assertEquals(2, outs.length())
    assertEquals(8, outs.getJSONObject(0).getInt("type"))
    assertEquals("HEADPHONES", outs.getJSONObject(0).getString("kind"))
    assertTrue(outs.getJSONObject(0).getBoolean("guessedHeadphones"))
    assertFalse(outs.getJSONObject(0).has("address")) // no Bluetooth MACs leave the phone
    assertTrue(outs.getJSONObject(1).isNull("kind"))
    assertTrue(j.getBoolean("mediaOnly"))
    assertEquals("geofence", j.getString("atHomeSource"))
    assertEquals(60_000L, j.getLong("geofenceAgeMs"))
    // Without detail the keys are still there, as null.
    val none = decisionJson("m1", inputs, Decision(Level.BUZZ, "home", emptyList()), 10)
    for (k in listOf("z", "proximity", "lux", "outputs", "mediaOnly", "atHomeSource", "geofenceAgeMs")) assertTrue(k, none.has(k) && none.isNull(k))
  }

  @Test fun overrideKinds() {
    fun kind(o: Override?) = decisionJson("m", inputs.copy(override = o), Decision(Level.LOUD, "x", emptyList()), 0)
    assertTrue(kind(null).isNull("override"))
    assertEquals("loud", kind(Override.LoudOk(5)).getJSONObject("override").getString("kind"))
    val home = kind(Override.QuietUntilHome).getJSONObject("override")
    assertEquals("quietUntilHome", home.getString("kind"))
    assertTrue(home.isNull("untilMs"))
  }

  @Test fun heldReasonAndMissingInputs() {
    val j = decisionJson("m", null, Decision(Level.SILENT, "error:read", emptyList()), 3, heldReason = "error")
    assertEquals("error", j.getString("heldReason"))
    assertEquals("SILENT", j.getString("level"))
    assertTrue(j.isNull("route"))
  }

  @Test fun decideSafelyDecides() {
    val (i, d) = decideSafely { inputs.copy(override = null, ringer = Ringer.NORMAL, faceDown = false, bold = true) }
    assertEquals(Level.LOUD, d.level)
    assertEquals("home", d.rule)
    assertTrue(i != null)
  }

  @Test fun decideSafelyIsSilentWhenReadingThrows() {
    val (i, d) = decideSafely { throw IllegalStateException("boom") }
    assertEquals(null, i)
    assertEquals(Level.SILENT, d.level)
    assertEquals("error:read", d.rule)
  }

  @Test fun decideSafelyIsSilentWhenDecidingThrows() {
    // A LocalDateTime that makes the sleep maths overflow: decide() itself throws.
    val (i, d) = decideSafely { inputs.copy(now = LocalDateTime.MAX, override = null, ringer = Ringer.NORMAL) }
    assertTrue(i != null)
    assertEquals(Level.SILENT, d.level)
    assertEquals("error:decide", d.rule)
  }

  @Test fun volumeFailureHoldsAtBuzz() {
    val loud = Decision(Level.LOUD, "home", emptyList())
    assertEquals(loud, afterVolume(loud, leaseOk = true))
    val held = afterVolume(loud, leaseOk = false)
    assertEquals(Level.BUZZ, held.level)
    assertEquals("home+volume-failed", held.rule)
  }

  @Test fun heldReasons() {
    assertEquals(null, heldReason(Decision(Level.LOUD, "home", emptyList()), inputsOk = true))
    assertEquals("level", heldReason(Decision(Level.BUZZ, "unknown-place", emptyList()), inputsOk = true))
    assertEquals("volume-failed", heldReason(Decision(Level.BUZZ, "home+volume-failed", emptyList()), inputsOk = true))
    assertEquals("error", heldReason(Decision(Level.SILENT, "error:read", emptyList()), inputsOk = false))
    assertEquals("error", heldReason(Decision(Level.SILENT, "error:decide", emptyList()), inputsOk = true))
  }

  @Test fun fileKeepsTheLast500LinesNewestFirst() {
    val dir = Files.createTempDirectory("decisions").toFile()
    try {
      val log = DecisionFile(File(dir, "decisions.jsonl"), max = 500)
      repeat(520) { log.append(JSONObject().put("n", it).toString()) }
      val all = File(dir, "decisions.jsonl").readLines()
      assertEquals(500, all.size)
      assertEquals(20, JSONObject(all.first()).getInt("n"))
      val recent = log.recent(3)
      assertEquals(listOf(519, 518, 517), recent.map { JSONObject(it).getInt("n") })
      assertEquals(500, log.recent(10_000).size)
      assertEquals(emptyList<String>(), DecisionFile(File(dir, "none.jsonl")).recent(5))
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test fun appendKeepsEachRecordOnOneLine() {
    val dir = Files.createTempDirectory("decisions").toFile()
    try {
      val log = DecisionFile(File(dir, "d.jsonl"))
      log.append("a\nb")
      assertEquals(1, File(dir, "d.jsonl").readLines().size)
    } finally {
      dir.deleteRecursively()
    }
  }
}
