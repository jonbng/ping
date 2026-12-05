package expo.modules.walkieservice

import android.content.Context

/** Relay connection settings. Persisted so a cold FCM wake (no JS) can still reach the relay. */
data class WalkieConfig(
  val relayUrl: String,
  val deviceId: String,
  val secret: String,
  val displayName: String,
  /** Per-user auth token (Bearer on HTTP, `token=` on WebSockets). Not the FCM push token. */
  val token: String = "",
)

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

  companion object {
    fun of(ctx: Context) = Prefs(SharedPrefsStore(ctx.applicationContext))
  }
}
