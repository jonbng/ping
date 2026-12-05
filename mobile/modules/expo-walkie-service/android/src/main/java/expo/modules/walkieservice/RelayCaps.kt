package expo.modules.walkieservice

import org.json.JSONObject

/**
 * What the relay said it can do, from its "hello" when the /ctl socket opens. Defaults are the v0 protocol:
 * a relay that never says hello gets the old behavior everywhere (an unknown field is ignored on both sides).
 */
object RelayCaps {
  /** One /tx socket can carry a whole call: start → end → start rolls to the next utterance, no reconnect. */
  @Volatile var txRoll = false
    private set

  fun apply(caps: JSONObject?) {
    if (caps == null) return
    txRoll = caps.optBoolean("txRoll", false)
    WalkieLog.i("ctl", "relay caps: txRoll=$txRoll")
  }
}
