package expo.modules.walkieservice

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

// The decision log (spec §6.7): one record per wake, kept on the phone next to walkie.log and posted to the relay.

/**
 * Reads the inputs and decides. Anything that throws on the way gives SILENT (held): a broken read must never
 * make a message play out loud. Returns the inputs when they were read, for the log.
 */
fun decideSafely(read: () -> Inputs): Pair<Inputs?, Decision> {
  val inputs = try {
    read()
  } catch (t: Throwable) {
    WalkieLog.i("gate", "reading inputs failed: ${t.javaClass.simpleName}: ${t.message}")
    return null to Decision(Level.SILENT, "error:read", emptyList())
  }
  return try {
    inputs to decide(inputs)
  } catch (t: Throwable) {
    WalkieLog.i("gate", "decide failed: ${t.javaClass.simpleName}: ${t.message}")
    inputs to Decision(Level.SILENT, "error:decide", emptyList())
  }
}

/**
 * TEMPORARY testing aid (Jonathan, 2026-12-05): in debuggable builds every message plays out loud, whatever the
 * gate decided, so the Loud path can be tested at night. Calls, other apps' recordings and failed reads still hold.
 * The real decision stays in the rule ("debug:always-loud (was SILENT blocker:dnd)"). Release builds are untouched
 * unless built with `-PtalkieAlwaysLoud=true` (BuildConfig.ALWAYS_LOUD_BUILD), for a standalone test build without
 * Metro. Turn off everywhere by setting this to false.
 */
const val DEBUG_ALWAYS_LOUD = true

fun debugAlwaysLoud(d: Decision, inputs: Inputs?, debuggable: Boolean): Decision {
  if (!DEBUG_ALWAYS_LOUD || !debuggable || d.level == Level.LOUD) return d
  if (inputs == null || inputs.inCall || inputs.otherRecording) return d
  return Decision(Level.LOUD, "debug:always-loud (was ${d.level} ${d.rule})", d.caps)
}

/** Loud needs Talkie's own volume confirmed (VolumeArbiter fails closed): otherwise hold the message at Buzz. */
fun afterVolume(d: Decision, leaseOk: Boolean): Decision =
  if (d.level != Level.LOUD || leaseOk) d else Decision(Level.BUZZ, d.rule + "+volume-failed", d.caps)

/** Why a message was held, for the log; null when it plays. */
fun heldReason(d: Decision, inputsOk: Boolean): String? = when {
  d.level == Level.LOUD -> null
  !inputsOk || d.rule.startsWith("error:") -> "error"
  d.rule.endsWith("+volume-failed") -> "volume-failed"
  else -> "level"
}

/** The JS-facing name of an override kind (also used by the module API). */
fun overrideKind(o: Override): String = when (o) {
  is Override.LoudOk -> "loud"
  is Override.Quiet -> "quiet"
  Override.QuietUntilHome -> "quietUntilHome"
}

fun overrideJson(o: Override?): Any = when (o) {
  null -> JSONObject.NULL
  else -> JSONObject().put("kind", overrideKind(o)).put("untilMs", when (o) {
    is Override.LoudOk -> o.untilMs
    is Override.Quiet -> o.untilMs
    Override.QuietUntilHome -> JSONObject.NULL
  })
}

private fun windowJson(w: Window) = JSONObject().put("startMin", w.startMin).put("endMin", w.endMin)

/**
 * One decision record: every [Inputs] field (unknown values as null; all null when the inputs couldn't be
 * read), the level, the deciding rule, the caps that lowered it, how long the read took, why it was held, and
 * the raw readings behind the inputs ([detail]; null keys without it). The outcome follows as a second line
 * ([outcomeJson], recorded with [DecisionLog.outcome]).
 */
fun decisionJson(
  msgId: String,
  i: Inputs?,
  d: Decision,
  readMs: Long,
  heldReason: String? = null,
  detail: ReadDetail? = null,
): JSONObject {
  val n = JSONObject.NULL
  val j = JSONObject()
    .put("msgId", msgId)
    .put("now", i?.now?.toString() ?: n)
    .put("nowMs", i?.nowMs ?: n)
    .put("dnd", i?.dnd ?: n)
    .put("inCall", i?.inCall ?: n)
    .put("otherRecording", i?.otherRecording ?: n)
    .put("ringer", i?.ringer?.name ?: n)
    .put("mediaVolumeZero", i?.mediaVolumeZero ?: n)
    .put("faceDown", i?.faceDown ?: n)
    .put("inPocket", i?.inPocket ?: n)
    .put("route", i?.route?.name ?: n)
    .put("atHome", i?.atHome ?: n)
    .put("appVisible", i?.appVisible ?: n)
    .put("override", i?.let { overrideJson(it.override) } ?: n)
    .put("bold", i?.bold ?: n)
    .put("sleep", i?.let { JSONObject().put("weeknight", windowJson(it.sleep.weeknight)).put("weekend", windowJson(it.sleep.weekend)) } ?: n)
    .put("level", d.level.name)
    .put("rule", d.rule)
    .put("caps", JSONArray(d.caps))
    .put("readMs", readMs)
    .put("z", detail?.z?.toDouble() ?: n)
    .put("proximity", detail?.proximity?.toDouble() ?: n)
    .put("lux", detail?.lux?.toDouble() ?: n)
    .put("outputs", detail?.let { dt ->
      // Type, confirmed kind and class guess; never the Bluetooth address.
      JSONArray(dt.outputs.map { o ->
        JSONObject().put("type", o.type).put("kind", o.kind?.name ?: n).put("guessedHeadphones", o.guessedHeadphones)
      })
    } ?: n)
    .put("mediaOnly", detail?.mediaOnly ?: n)
    .put("atHomeSource", detail?.atHomeSource ?: n)
    .put("geofenceAgeMs", detail?.geofenceAgeMs ?: n)
  if (heldReason != null) j.put("heldReason", heldReason)
  return j
}

/** JSON lines, keeping the last [max]. Not thread-safe by itself: [DecisionLog] calls it from one thread. */
class DecisionFile(private val file: File, private val max: Int = 500) {
  fun append(line: String) {
    val one = line.replace('\n', ' ').replace('\r', ' ')
    file.parentFile?.mkdirs()
    file.appendText(one + "\n")
    val lines = file.readLines()
    if (lines.size > max) {
      val tmp = File(file.parentFile, file.name + ".tmp")
      tmp.writeText(lines.takeLast(max).joinToString("\n", postfix = "\n"))
      if (!tmp.renameTo(file)) { file.writeText(tmp.readText()); tmp.delete() }
    }
  }

  /** The last [n] records, newest first. */
  fun recent(n: Int): List<String> =
    if (!file.isFile) emptyList() else file.readLines().filter { it.isNotBlank() }.takeLast(n).reversed()
}

object DecisionLog {
  private const val MAX_LINES = 500
  private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "walkie-decisions").apply { isDaemon = true } }

  private fun file(ctx: Context) = DecisionFile(File(ctx.applicationContext.filesDir, "decisions.jsonl"), MAX_LINES)

  /** Appends [json] to files/decisions.jsonl and posts it to the relay. Fire-and-forget: never blocks or throws. */
  fun record(ctx: Context, client: RelayClient, deviceId: String, json: JSONObject) {
    val app = ctx.applicationContext
    try {
      io.execute {
        try { file(app).append(json.toString()) } catch (e: Exception) { WalkieLog.i("decisions", "write failed: ${e.message}") }
        try {
          client.post("/metrics/decision", JSONObject().put("deviceId", deviceId).put("msgId", json.optString("msgId")).put("decision", json))
        } catch (e: Exception) {
          WalkieLog.i("decisions", "post failed: ${e.message}")
        }
      }
    } catch (e: Exception) {
      WalkieLog.i("decisions", "record failed: ${e.message}")
    }
  }

  /** Appends the outcome line for [msgId] (played, held, held-timeout, route-changed) and posts it like a decision. */
  fun outcome(ctx: Context, client: RelayClient, deviceId: String, msgId: String, outcome: String, why: String? = null) {
    WalkieLog.i("decisions", "$msgId outcome=$outcome" + (why?.let { " ($it)" } ?: ""))
    record(ctx, client, deviceId, outcomeJson(msgId, outcome, System.currentTimeMillis(), why))
  }

  /** The last [n] records (JSON strings), newest first. Decision lines have "level"; outcome lines have "outcome". Reads the file: call it off the main thread. */
  fun recent(ctx: Context, n: Int): List<String> = try { file(ctx).recent(n) } catch (e: Exception) { emptyList() }
}
