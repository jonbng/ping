package expo.modules.walkieservice

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Relay connection settings. Persisted so a cold FCM wake (no JS) can still reach the relay. */
data class WalkieConfig(
  val relayUrl: String,
  val deviceId: String,
  val secret: String,
  val displayName: String,
  /** Per-user auth token (Bearer on HTTP, `token=` on WebSockets). Not the FCM push token. */
  val token: String = "",
)

/** Where home is (Task 4). [bssids] are the home Wi-Fi access points. */
data class Home(val lat: Double, val lon: Double, val radiusM: Float, val bssids: Set<String>)

/** What the user said a Bluetooth device is. Absent = never asked (the gate treats it as unconfirmed). */
enum class BtKind { HEADPHONES, CAR, SPEAKER }

interface KeyValueStore {
  fun getString(key: String): String?
  fun putString(key: String, value: String?)
}

class InMemoryKeyValueStore : KeyValueStore {
  private val map = HashMap<String, String>()
  override fun getString(key: String) = map[key]
  override fun putString(key: String, value: String?) {
    if (value == null) map.remove(key) else map[key] = value
  }
  /** Test helper: the keys currently stored. */
  fun keys(): Set<String> = map.keys.toSet()
}

private class SharedPrefsStore(ctx: Context) : KeyValueStore {
  private val sp = ctx.getSharedPreferences("expo-walkie-service", Context.MODE_PRIVATE)
  override fun getString(key: String): String? = sp.getString(key, null)
  // commit() (sync): the process may be killed right after a write during a cold wake.
  override fun putString(key: String, value: String?) {
    sp.edit().apply { if (value == null) remove(key) else putString(key, value) }.commit()
  }
}

class Prefs(private val store: KeyValueStore) {
  var config: WalkieConfig?
    get() {
      val url = store.getString("relayUrl") ?: return null
      return WalkieConfig(
        relayUrl = url,
        deviceId = store.getString("deviceId") ?: return null,
        secret = store.getString("secret") ?: return null,
        displayName = store.getString("displayName") ?: "",
        token = store.getString("token") ?: "",
      )
    }
    set(v) {
      store.putString("relayUrl", v?.relayUrl)
      store.putString("deviceId", v?.deviceId)
      store.putString("secret", v?.secret)
      store.putString("displayName", v?.displayName)
      store.putString("token", v?.token)
    }

  var warmMode: Boolean
    get() = store.getString("warmMode") == "1"
    set(v) = store.putString("warmMode", if (v) "1" else null)

  /** Capture source for the mic experiment (spec C2): "voice" = VOICE_COMMUNICATION (AEC/NS), "mic" = MIC. */
  var micSource: String
    get() = store.getString("micSource") ?: "voice"
    set(v) = store.putString("micSource", if (v == "voice") null else v)

  // --- Playback safety settings. Read on a cold FCM wake: a corrupt stored value must read as the
  // default, never throw. ---

  /** Setting an invalid window (minutes outside 0..1439, or start == end) throws IllegalArgumentException. */
  var sleep: SleepWindows
    get() = readJson("safety.sleep") { o ->
      SleepWindows(readWindow(o.getJSONObject("weeknight")), readWindow(o.getJSONObject("weekend")))
    } ?: SleepWindows.DEFAULT
    set(v) {
      requireValid(v.weeknight)
      requireValid(v.weekend)
      store.putString("safety.sleep", JSONObject()
        .put("weeknight", windowJson(v.weeknight))
        .put("weekend", windowJson(v.weekend))
        .toString())
    }

  var bold: Boolean
    get() = store.getString("safety.bold") == "1"
    set(v) = store.putString("safety.bold", if (v) "1" else null)

  var home: Home?
    get() = readJson("safety.home") { o ->
      val arr = o.getJSONArray("bssids")
      Home(
        lat = o.getDouble("lat"),
        lon = o.getDouble("lon"),
        radiusM = o.getDouble("radiusM").toFloat(),
        bssids = (0 until arr.length()).map { arr.getString(it) }.toSet(),
      )
    }
    set(v) = store.putString("safety.home", v?.let {
      JSONObject()
        .put("lat", it.lat)
        .put("lon", it.lon)
        .put("radiusM", it.radiusM.toDouble())
        .put("bssids", JSONArray(it.bssids.toList()))
        .toString()
    })

  /** Last geofence verdict (written by the geofence receiver). null = never reported. */
  var atHomeGeofence: Boolean?
    get() = when (store.getString("safety.atHomeGeofence")) { "1" -> true; "0" -> false; else -> null }
    set(v) = store.putString("safety.atHomeGeofence", v?.let { if (it) "1" else "0" })

  var atHomeUpdatedMs: Long
    get() = store.getString("safety.atHomeUpdatedMs")?.toLongOrNull() ?: 0L
    set(v) = store.putString("safety.atHomeUpdatedMs", v.toString())

  fun btKind(address: String): BtKind? =
    store.getString("safety.btKind.$address")?.let { s -> BtKind.entries.firstOrNull { it.name == s } }

  fun setBtKind(address: String, kind: BtKind) = store.putString("safety.btKind.$address", kind.name)

  var override: Override?
    get() = readJson("safety.override") { o ->
      when (o.getString("kind")) {
        "loudOk" -> Override.LoudOk(o.getLong("untilMs"))
        "quiet" -> Override.Quiet(o.getLong("untilMs"))
        "quietUntilHome" -> Override.QuietUntilHome
        else -> null
      }
    }
    set(v) = store.putString("safety.override", when (v) {
      null -> null
      is Override.LoudOk -> JSONObject().put("kind", "loudOk").put("untilMs", v.untilMs)
      is Override.Quiet -> JSONObject().put("kind", "quiet").put("untilMs", v.untilMs)
      Override.QuietUntilHome -> JSONObject().put("kind", "quietUntilHome")
    }?.toString())

  fun lastKnockMs(friendId: String): Long =
    store.getString("safety.lastKnockMs.$friendId")?.toLongOrNull() ?: 0L

  fun setLastKnockMs(friendId: String, ms: Long) = store.putString("safety.lastKnockMs.$friendId", ms.toString())

  /** Messages held for [friendId] since the held notification was last opened or dismissed. */
  fun heldCount(friendId: String): Int = store.getString("safety.heldCount.$friendId")?.toIntOrNull() ?: 0

  fun setHeldCount(friendId: String, n: Int) =
    store.putString("safety.heldCount.$friendId", if (n == 0) null else n.toString())

  var safetyOnboarded: Boolean
    get() = store.getString("safety.onboarded") == "1"
    set(v) = store.putString("safety.onboarded", if (v) "1" else null)

  /** Records that [bssid] was seen during the night [nightKey]. Keeps the last 7 distinct nights. */
  fun nightBssidSeen(bssid: String, nightKey: String) {
    val nights = readNights(bssid).filter { it != nightKey } + nightKey
    store.putString("safety.nights.$bssid", JSONArray(nights.takeLast(MAX_NIGHTS)).toString())
  }

  /** Distinct nights (of the last 7 kept) on which [bssid] was seen. */
  fun nightsSeen(bssid: String): Int = readNights(bssid).size

  private fun readNights(bssid: String): List<String> = readJson("safety.nights.$bssid", ::JSONArray) { a ->
    (0 until a.length()).map { a.getString(it) }.distinct()
  } ?: emptyList()

  private fun <T> readJson(key: String, parse: (JSONObject) -> T?): T? = readJson(key, ::JSONObject, parse)

  /** Parses the stored value; any failure (missing, corrupt, wrong shape, invalid) reads as null. */
  private fun <J, T> readJson(key: String, ctor: (String) -> J, parse: (J) -> T?): T? {
    val raw = store.getString(key) ?: return null
    return try { parse(ctor(raw)) } catch (e: Exception) { null }
  }

  companion object {
    private const val MAX_NIGHTS = 7

    private fun requireValid(w: Window) {
      require(w.startMin in 0..1439 && w.endMin in 0..1439) { "sleep window minutes must be in 0..1439: $w" }
      require(w.startMin != w.endMin) { "sleep window start == end: $w" }
    }

    private fun windowJson(w: Window) = JSONObject().put("startMin", w.startMin).put("endMin", w.endMin)

    private fun readWindow(o: JSONObject) = Window(o.getInt("startMin"), o.getInt("endMin")).also(::requireValid)

    fun of(ctx: Context) = Prefs(SharedPrefsStore(ctx.applicationContext))
  }
}
