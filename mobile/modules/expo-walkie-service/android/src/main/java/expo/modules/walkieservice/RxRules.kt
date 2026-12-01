package expo.modules.walkieservice

import org.json.JSONObject

// Small pure rules of the receive path (spec §6.4, §6.7), kept apart from WalkieService so they can be tested.

/** A LOUD message stops as soon as the output differs from the one the decision was made for, in any direction:
 *  even a switch to headphones (simpler, and safe). */
fun routeChangeStops(decided: Route, current: Route): Boolean = current != decided

/** ACTION_AUDIO_BECOMING_NOISY: audio is about to move from an external output to the phone's speaker. */
fun noisyStops(decided: Route): Boolean = decided != Route.SPEAKER

/** "Quiet until I'm home" ends the first time the phone is known to be home. */
fun clearsQuietUntilHome(o: Override?, atHome: Boolean?): Boolean = o is Override.QuietUntilHome && atHome == true

/** A LOUD message that never produced audio (track build failed, gain refused, socket died first) was not
 *  heard: ack it as held, never as played. */
fun endAck(firstAudioMarked: Boolean): String = if (firstAudioMarked) "played" else "held"

/** A LOUD message that never made a sound gets the held notification only if any audio arrived at all; an
 *  empty message is acked quietly. */
fun noAudioNotifies(framesReceived: Long): Boolean = framesReceived > 0

/** The outcome record for a held message: [forced] (e.g. "route-changed") wins over how the wait ended. */
fun heldOutcome(forced: String?, gaveUp: Boolean): String = forced ?: if (gaveUp) "held-timeout" else "held"

/** The second log line per message: what happened after the decision. It has no "level", which tells it apart. */
fun outcomeJson(msgId: String, outcome: String, atMs: Long, why: String?): JSONObject =
  JSONObject().put("msgId", msgId).put("outcome", outcome).put("atMs", atMs).also { if (why != null) it.put("why", why) }

/** setOverride's minutes from JS: null → 60; otherwise a whole number in 1..1440, else null (rejected). */
fun overrideMinutes(m: Double?): Int? {
  if (m == null) return 60
  if (!m.isFinite() || m != Math.floor(m) || m < 1 || m > 24 * 60) return null
  return m.toInt()
}
