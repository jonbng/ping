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

/** Last home-geofence verdict and when it arrived. [atHome] null = never reported. */
data class GeofenceState(val atHome: Boolean?, val atMs: Long) {
  companion object { val NONE = GeofenceState(null, 0L) }
}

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

  /** Testing aid: every message plays out loud whatever the gate decides (see [debugAlwaysLoud]). On by default for now. */
  var alwaysLoud: Boolean
    get() = store.getString("alwaysLoud") != "0"
    set(v) = store.putString("alwaysLoud", if (v) null else "0")

  /** How loud messages and the knock play on the phone speaker. An unknown stored value reads as the default. */
  var loudness: Loudness
    get() = Loudness.of(store.getString("loudness"))
    set(v) = store.putString("loudness", if (v == Loudness.DEFAULT) null else v.key)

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

  /** True once the sleep window was set by hand (setSleep): the learner then leaves it alone. */
  var sleepManual: Boolean
    get() = store.getString("safety.sleepManual") == "1"
    set(v) = store.putString("safety.sleepManual", if (v) "1" else null)

  /** When sleep learning started (the first sample); [nowMs] if it hasn't yet. */
  fun sleepLearnSinceMs(nowMs: Long): Long = store.getString("safety.sleepSince")?.toLongOrNull() ?: nowMs

  /** The learner's samples, oldest first. Stored as [atMs, on 0/1, alarmMs or 0]. */
  val sleepSamples: List<SleepSample>
    get() = readJson("safety.sleepSamples", ::JSONArray) { a ->
      (0 until a.length()).map { i ->
        val e = a.getJSONArray(i)
        SleepSample(e.getLong(0), e.getInt(1) == 1, e.getLong(2).takeIf { it > 0 })
      }
    } ?: emptyList()

  /** Appends [s] and drops samples older than [keepAfterMs]. */
  fun addSleepSample(s: SleepSample, keepAfterMs: Long) {
    if (store.getString("safety.sleepSince") == null) store.putString("safety.sleepSince", s.atMs.toString())
    val kept = (sleepSamples + s).filter { it.atMs >= keepAfterMs }
    store.putString("safety.sleepSamples", JSONArray(kept.map {
      JSONArray().put(it.atMs).put(if (it.screenOn) 1 else 0).put(it.alarmMs ?: 0L)
    }).toString())
  }

  var bold: Boolean
    get() = store.getString("safety.bold") == "1"
    set(v) = store.putString("safety.bold", if (v) "1" else null)

  /** BSSIDs are stored lowercase. An invalid home (non-finite or out-of-range coordinates, radius <= 0)
   *  reads as null; setting one writes nothing and is logged (never throws: called from receivers). */
  var home: Home?
    get() = readJson("safety.home") { o ->
      val arr = o.getJSONArray("bssids")
      Home(
        lat = o.getDouble("lat"),
        lon = o.getDouble("lon"),
        radiusM = o.getDouble("radiusM").toFloat(),
        bssids = (0 until arr.length()).map { normBssid(arr.getString(it)) }.toSet(),
      ).takeIf(::isValidHome)
    }
    set(v) {
      if (v != null && !isValidHome(v)) {
        WalkieLog.i("prefs", "rejected invalid home (lat=${v.lat}, lon=${v.lon}, radiusM=${v.radiusM})")
        return
      }
      store.putString("safety.home", v?.let {
        JSONObject()
          .put("lat", it.lat)
          .put("lon", it.lon)
          .put("radiusM", it.radiusM.toDouble())
          .put("bssids", JSONArray(it.bssids.map(::normBssid).distinct()))
          .toString()
      })
    }

  /** Last geofence verdict and its time, stored together so a reader never sees one without the other. */
  val atHomeGeofenceState: GeofenceState
    get() = readJson("safety.geofence") { o ->
      val at = if (o.isNull("atHome")) null else o.getBoolean("atHome")
      GeofenceState(at, o.getLong("atMs"))
    } ?: GeofenceState.NONE

  fun setAtHomeGeofence(value: Boolean?, atMs: Long) = store.putString(
    "safety.geofence",
    JSONObject().put("atHome", value ?: JSONObject.NULL).put("atMs", atMs).toString(),
  )

  /** Addresses are keyed uppercase. */
  fun btKind(address: String): BtKind? =
    store.getString("safety.btKind.${normBtAddress(address)}")?.let { s -> BtKind.entries.firstOrNull { it.name == s } }

  fun setBtKind(address: String, kind: BtKind) = store.putString("safety.btKind.${normBtAddress(address)}", kind.name)

  /** Whether the "headphones, car or speaker?" question was already posted for [address] (asked once). */
  fun btAsked(address: String): Boolean = store.getString("safety.btAsked.${normBtAddress(address)}") == "1"

  fun markBtAsked(address: String) = store.putString("safety.btAsked.${normBtAddress(address)}", "1")

  /** The user answered "No" to "Is this home?" on this Wi-Fi: never ask about it again. */
  fun homeDeclined(bssid: String): Boolean = store.getString("safety.homeDeclined.${normBssid(bssid)}") == "1"

  fun declineHome(bssid: String) = store.putString("safety.homeDeclined.${normBssid(bssid)}", "1")

  /** Reads and writes go through one process-wide lock (the tile, the module and the gate all change it). */
  var override: Override?
    get() = synchronized(OVERRIDE_LOCK) { readOverride() }
    set(v) = synchronized(OVERRIDE_LOCK) { writeOverride(v) }

  /** Compare-and-set: clears the override only if [expected] holds for the stored one. True if it cleared it. */
  fun clearOverrideIf(expected: (Override?) -> Boolean): Boolean = synchronized(OVERRIDE_LOCK) {
    if (!expected(readOverride())) return false
    writeOverride(null)
    true
  }

  /** Read-modify-write under the lock; returns the stored result. */
  fun updateOverride(f: (Override?) -> Override?): Override? = synchronized(OVERRIDE_LOCK) {
    f(readOverride()).also(::writeOverride)
  }

  private fun readOverride(): Override? = readJson("safety.override") { o ->
    when (o.getString("kind")) {
      "loudOk" -> Override.LoudOk(o.getLong("untilMs"))
      "quiet" -> Override.Quiet(o.getLong("untilMs"))
      "quietUntilHome" -> Override.QuietUntilHome
      else -> null
    }
  }

  private fun writeOverride(v: Override?) = store.putString("safety.override", when (v) {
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

  /** A friend's sound ID recipe (JSON), synced from JS (sound IDs spec §7.2); null if unknown. */
  fun friendSound(friendId: String): String? = try {
    store.getString("sound.friends")?.let { JSONObject(it).optString(friendId).ifEmpty { null } }
  } catch (e: Exception) {
    null
  }

  /** Replaces every friend's recipe: friends missing from [map] are forgotten. */
  fun setFriendSounds(map: Map<String, String>) {
    val o = JSONObject()
    for ((id, json) in map) o.put(id, json)
    store.putString("sound.friends", o.toString())
  }

  /** When a friend's arrive sound last played (sound IDs spec §5.3), 0 if never. */
  fun lastArriveSoundMs(friendId: String): Long = store.getString("sound.arriveMs.$friendId")?.toLongOrNull() ?: 0L

  fun setLastArriveSoundMs(friendId: String, ms: Long) = store.putString("sound.arriveMs.$friendId", ms.toString())

  var safetyOnboarded: Boolean
    get() = store.getString("safety.onboarded") == "1"
    set(v) = store.putString("safety.onboarded", if (v) "1" else null)

  /** Records that [bssid] was seen during the night [nightKey]. Keeps the last 7 distinct nights. */
  fun nightBssidSeen(bssid: String, nightKey: String) {
    val nights = readNights(bssid).filter { it != nightKey } + nightKey
    store.putString("safety.nights.${normBssid(bssid)}", JSONArray(nights.takeLast(MAX_NIGHTS)).toString())
  }

  /** Distinct nights (of the last 7 kept) on which [bssid] was seen. */
  fun nightsSeen(bssid: String): Int = readNights(bssid).size

  /** The nights kept for [bssid], oldest first. */
  fun nights(bssid: String): List<String> = readNights(bssid)

  private fun readNights(bssid: String): List<String> = readJson("safety.nights.${normBssid(bssid)}", ::JSONArray) { a ->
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
    private val OVERRIDE_LOCK = Any()

    private fun requireValid(w: Window) {
      require(w.startMin in 0..1439 && w.endMin in 0..1439) { "sleep window minutes must be in 0..1439: $w" }
      require(w.startMin != w.endMin) { "sleep window start == end: $w" }
    }

    /** BSSIDs compare case-insensitively: Android reports them lowercase, but not every source does. */
    fun normBssid(b: String): String = b.lowercase()

    private fun isValidHome(h: Home) =
      h.lat.isFinite() && h.lon.isFinite() && h.lat in -90.0..90.0 && h.lon in -180.0..180.0 &&
        h.radiusM.isFinite() && h.radiusM > 0f

    private fun windowJson(w: Window) = JSONObject().put("startMin", w.startMin).put("endMin", w.endMin)

    private fun readWindow(o: JSONObject) = Window(o.getInt("startMin"), o.getInt("endMin")).also(::requireValid)

    fun of(ctx: Context) = Prefs(SharedPrefsStore(ctx.applicationContext))
  }
}
