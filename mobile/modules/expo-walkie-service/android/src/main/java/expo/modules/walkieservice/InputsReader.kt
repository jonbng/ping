package expo.modules.walkieservice

import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.app.NotificationManager
import android.bluetooth.BluetoothManager
import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import android.os.SystemClock
import java.time.LocalDateTime
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

// Reads the gate's inputs at wake (spec §6.1, §6.2, §6.8). Blocking, about 150 ms at most: call it off the
// main thread. Never throws: a failed system read takes the value that gives the quieter level, a sensor
// that doesn't answer in time is unknown (null), and so is a missing BSSID.

/** What InputsReader saw behind the [Inputs], for the decision log only (spec §6.7). */
data class ReadDetail(
  val z: Float?,
  val proximity: Float?,
  val lux: Float?,
  val outputs: List<OutDev>,
  /** True if [outputs] are the devices media routes to (API 33+), false if every output. */
  val mediaOnly: Boolean,
  /** "bssid", "geofence" or "none": what [Inputs.atHome] came from. */
  val atHomeSource: String,
  /** Age of the last geofence verdict; null if there never was one. */
  val geofenceAgeMs: Long?,
)

data class Reading(val inputs: Inputs, val detail: ReadDetail)

/** The media route and the outputs it was derived from. */
data class RouteReading(val route: Route, val outputs: List<OutDev>, val mediaOnly: Boolean)

class InputsReader(ctx: Context, private val prefs: Prefs) {
  private val ctx = ctx.applicationContext

  fun read(): Inputs = readDetailed().inputs

  /** The route right now (the same logic as at wake), e.g. after an output change during playback. Never throws:
   *  a failed read is BT_UNKNOWN. */
  fun currentRoute(): Route = readRoute().route

  private fun readRoute(): RouteReading = safeRead("route", quiet = RouteReading(Route.BT_UNKNOWN, emptyList(), false)) {
    val am = ctx.getSystemService(AudioManager::class.java)
    val forMedia = if (Build.VERSION.SDK_INT >= 33) safeRead("mediaRoute", quiet = null) {
      am.getAudioDevicesForAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
    } else null
    val outs = mediaDevices(forMedia, am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()).map(::outDev)
    RouteReading(routeFor(outs), outs, !forMedia.isNullOrEmpty())
  }

  fun readDetailed(): Reading {
    val t0 = SystemClock.elapsedRealtime()
    val sensors = safeRead("sensors", quiet = null) { SensorSample.start(ctx) }

    val nm = ctx.getSystemService(NotificationManager::class.java)
    val am = ctx.getSystemService(AudioManager::class.java)
    val dnd = safeRead("dnd", quiet = true) { isDnd(nm.currentInterruptionFilter) }
    // Talkie's own live talk puts the phone in communication mode: that isn't "a call" (live talk spec §5.6).
    val inCall = safeRead("inCall", quiet = true) { isInCall(am.mode) && !LiveAudio.active }
    val otherRec = safeRead("otherRecording", quiet = true) {
      otherRecording(am.activeRecordingConfigurations.map { it.clientAudioSessionId }, OwnRecording.snapshot())
    }
    val ringer = safeRead("ringer", quiet = Ringer.SILENT) { ringerFrom(am.ringerMode) }
    val mediaZero = safeRead("mediaVolume", quiet = true) { am.getStreamVolume(AudioManager.STREAM_MUSIC) == 0 }
    val rr = readRoute()
    val route = rr.route
    val routeDetail = (if (rr.mediaOnly) "media:" else "all:") +
      rr.outputs.joinToString(",") { "${it.type}" + if (it.type in BT_TYPES) "@${it.address}/${it.kind}/${it.guessedHeadphones}" else "" }
    val bssid = safeRead("bssid", quiet = null) { currentBssid(ctx) }
    val home = prefs.home
    val geo = prefs.atHomeGeofenceState
    val nowMs = System.currentTimeMillis()
    val atHome = atHome(bssid, home, geo.atHome, nowMs - geo.atMs)
    val interactive = safeRead("interactive", quiet = false) { ctx.getSystemService(PowerManager::class.java).isInteractive }
    val locked = safeRead("keyguard", quiet = true) { ctx.getSystemService(KeyguardManager::class.java).isKeyguardLocked }
    val focused = AppVisibility.hasFocus()
    val appVisible = isAppVisible(AppVisibility.foreground, focused, interactive, locked)

    val budget = SENSOR_BUDGET_MS - (SystemClock.elapsedRealtime() - t0)
    val s = sensors?.finish(budget) ?: SensorValues(null, null, null, null)
    val faceDown = s.z?.let(::isFaceDown)
    val inPocket = s.proximityNear?.let { isInPocket(it, s.lux) }

    val inputs = Inputs(
      now = LocalDateTime.now(),
      nowMs = nowMs,
      dnd = dnd,
      inCall = inCall,
      otherRecording = otherRec,
      ringer = ringer,
      mediaVolumeZero = mediaZero,
      faceDown = faceDown,
      inPocket = inPocket,
      route = route,
      atHome = atHome,
      appVisible = appVisible,
      override = prefs.override,
      bold = prefs.bold,
      sleep = prefs.sleep,
    )
    val ms = SystemClock.elapsedRealtime() - t0
    val bssidTag = when {
      bssid == null -> "none"
      home != null && bssid in home.bssids -> "home"
      else -> "other"
    }
    WalkieLog.i(
      "inputs",
      "read in ${ms}ms: dnd=$dnd call=$inCall otherRec=$otherRec ringer=$ringer mediaZero=$mediaZero " +
        "z=${s.z} prox=${s.proximity} near=${s.proximityNear} lux=${s.lux} faceDown=$faceDown pocket=$inPocket " +
        "route=$route [$routeDetail] bssid=$bssidTag geofence=${geo.atHome}@${(nowMs - geo.atMs) / 1000}s " +
        "atHome=$atHome fg=${AppVisibility.foreground} focus=$focused interactive=$interactive locked=$locked " +
        "appVisible=$appVisible " +
        "override=${inputs.override} bold=${inputs.bold}",
    )
    val detail = ReadDetail(
      z = s.z,
      proximity = s.proximity,
      lux = s.lux,
      outputs = rr.outputs,
      mediaOnly = rr.mediaOnly,
      atHomeSource = atHomeSource(bssid, home, geo.atHome, nowMs - geo.atMs),
      geofenceAgeMs = if (geo.atMs > 0) nowMs - geo.atMs else null,
    )
    return Reading(inputs, detail)
  }

  /** [OutDev.lookupOk] is false when a Bluetooth read threw (address, or the class guess for an unconfirmed device). */
  internal fun outDev(d: AudioDeviceInfo): OutDev {
    if (d.type !in BT_TYPES) return OutDev(d.type)
    var addrOk = true
    val a = try { d.address } catch (e: Exception) {
      WalkieLog.i("inputs", "btAddress read failed: ${e.message}")
      addrOk = false
      null
    }?.takeIf { it.isNotBlank() }?.let(::normBtAddress)
    val kind = a?.let(prefs::btKind)
    val guess = if (a != null && kind == null) guessFromClass(a) else false
    return OutDev(d.type, a, kind, guess == true, lookupOk = addrOk && guess != null)
  }

  /** null if the read threw. */
  @SuppressLint("MissingPermission")
  private fun guessFromClass(address: String): Boolean? = safeRead("btClass", quiet = null) {
    val adapter = ctx.getSystemService(BluetoothManager::class.java)?.adapter ?: return@safeRead false
    val cls = adapter.getRemoteDevice(address).bluetoothClass ?: return@safeRead false
    guessBtHeadphones(cls.majorDeviceClass, cls.deviceClass)
  }

  /**
   * What is playing right now: the track's [routed] device when known (the source of truth), else the media
   * route read. Never throws. Blocking binder calls: call it off the main thread.
   */
  fun observe(routed: AudioDeviceInfo?): RouteObs {
    if (routed != null) {
      val d = try { outDev(routed) } catch (e: Exception) { null }
      if (d != null) return observeRoute(listOf(d))
    }
    return observeRoute(readRoute().outputs)
  }

  companion object {
    const val SENSOR_BUDGET_MS = 150L
  }
}

/** The current Wi-Fi BSSID (lowercase), or null without Wi-Fi or without location access. */
@Suppress("DEPRECATION")
fun currentBssid(ctx: Context): String? =
  cleanBssid(ctx.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo?.bssid)

// ---------- Sensors ----------

internal data class SensorValues(val z: Float?, val proximity: Float?, val proximityNear: Boolean?, val lux: Float?)

/** One sample each from the accelerometer, proximity and light sensors, registered together. */
internal class SensorSample private constructor(private val sm: SensorManager) : SensorEventListener {
  // One count per sensor: counted down by its first usable sample, or at once if it's missing or won't register.
  private val latch = CountDownLatch(3)
  @Volatile private var registeredNs = Long.MAX_VALUE
  @Volatile private var proxMaxRange = 0f
  @Volatile private var z: Float? = null
  @Volatile private var proximity: Float? = null
  @Volatile private var lux: Float? = null

  override fun onSensorChanged(e: SensorEvent) {
    if (!acceptSample(e.sensor.type, e.timestamp, registeredNs)) return
    synchronized(this) {
      when (e.sensor.type) {
        Sensor.TYPE_ACCELEROMETER -> if (z == null) { z = e.values[2]; latch.countDown() }
        Sensor.TYPE_PROXIMITY -> if (proximity == null) { proximity = e.values[0]; latch.countDown() }
        Sensor.TYPE_LIGHT -> if (lux == null) { lux = e.values[0]; latch.countDown() }
      }
    }
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  private fun register(type: Int, h: Handler) {
    val ok = try {
      val sensor = sm.getDefaultSensor(type)
      if (type == Sensor.TYPE_PROXIMITY) sensor?.let { proxMaxRange = it.maximumRange }
      // GAME: fast enough for one sample, and no HIGH_SAMPLING_RATE_SENSORS permission needed.
      sensor != null && sm.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME, h)
    } catch (e: Exception) {
      WalkieLog.i("inputs", "sensor $type register failed: ${e.message}")
      false
    }
    if (!ok) latch.countDown()
  }

  /** Waits at most [budgetMs] for the samples still missing, then unregisters. Missing ones stay null. */
  fun finish(budgetMs: Long): SensorValues {
    try { latch.await(budgetMs.coerceAtLeast(0), TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
    unregister()
    val p = proximity
    return SensorValues(z, p, p?.let { isNear(it, proxMaxRange) }, lux)
  }

  private fun unregister() {
    try { sm.unregisterListener(this) } catch (_: Exception) {}
  }

  companion object {
    private val thread by lazy { HandlerThread("walkie-sensors").apply { start() } }

    fun start(ctx: Context): SensorSample {
      val s = SensorSample(ctx.getSystemService(SensorManager::class.java))
      try {
        val h = Handler(thread.looper)
        s.registeredNs = SystemClock.elapsedRealtimeNanos()
        for (type in listOf(Sensor.TYPE_ACCELEROMETER, Sensor.TYPE_PROXIMITY, Sensor.TYPE_LIGHT)) s.register(type, h)
      } catch (e: Exception) {
        s.unregister()
        throw e
      }
      return s
    }
  }
}

// ---------- Pure helpers (tested) ----------

private const val FACE_DOWN_Z = -7.0f
private const val DARK_LUX = 10f
private const val NEAR_CM = 5f
private const val GEOFENCE_FRESH_MS = 6 * 3_600_000L

internal val WIRED_TYPES = setOf(
  AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
  AudioDeviceInfo.TYPE_WIRED_HEADSET,
  AudioDeviceInfo.TYPE_USB_HEADSET,
)

/** Bluetooth outputs (SCO included: same device, same kind). A BLE speaker is Bluetooth too. */
internal val BT_TYPES = setOf(
  AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
  AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
  AudioDeviceInfo.TYPE_BLE_HEADSET,
  AudioDeviceInfo.TYPE_BLE_SPEAKER,
)

/** The phone's own outputs. Only these together make the SPEAKER route. */
internal val BUILTIN_TYPES = setOf(
  AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
  AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
  AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE,
  AudioDeviceInfo.TYPE_TELEPHONY,
  AudioDeviceInfo.TYPE_REMOTE_SUBMIX,
)

/** One output device. [address], [kind] and [guessedHeadphones] matter only for Bluetooth types. */
data class OutDev(
  val type: Int,
  val address: String? = null,
  val kind: BtKind? = null,
  val guessedHeadphones: Boolean = false,
  /** False if reading the Bluetooth details threw: [kind]/[guessedHeadphones] may be wrong. */
  val lookupOk: Boolean = true,
)

/** The kind of output, from its type alone: a change here is always a real change of device. */
enum class OutCategory { BUILTIN, WIRED, BT, OTHER }

fun outCategory(type: Int): OutCategory = when (type) {
  in BUILTIN_TYPES -> OutCategory.BUILTIN
  in WIRED_TYPES -> OutCategory.WIRED
  in BT_TYPES -> OutCategory.BT
  else -> OutCategory.OTHER
}

/** One look at the output: its route, the category of the device behind it (null when nothing could be read)
 *  and whether its Bluetooth details were read cleanly. */
data class RouteObs(val route: Route, val category: OutCategory?, val kindKnown: Boolean)

/** Observes [outputs] with the same rules as the wake read ([routeFor]). No outputs = a failed read. */
fun observeRoute(outputs: List<OutDev>): RouteObs {
  if (outputs.isEmpty()) return RouteObs(Route.BT_UNKNOWN, null, false)
  val route = routeFor(outputs)
  if (route == Route.SPEAKER) return RouteObs(Route.SPEAKER, OutCategory.BUILTIN, true)
  val dev = outputs.first { deviceRoute(it) == route }
  return RouteObs(route, outCategory(dev.type), dev.lookupOk)
}

/**
 * Whether a LOUD message must stop, given what the decision saw and what plays now. A change of device category
 * always stops. Within one category only a clean read can stop it, so a failed Bluetooth lookup isn't taken for a
 * change. When either side has no category (a failed read), a clean, different current read stops it.
 */
fun routeObsStops(decided: RouteObs, now: RouteObs): Boolean {
  if (decided.category != null && now.category != null) {
    if (decided.category != now.category) return true
    if (!decided.kindKnown || !now.kindKnown) return false
    return decided.route != now.route
  }
  return now.category != null && now.kindKnown && decided.route != now.route
}

/** Gravity mostly along −z: the screen faces the table. */
internal fun isFaceDown(z: Float): Boolean = z < FACE_DOWN_Z

internal fun isNear(distanceCm: Float, maxRange: Float): Boolean = distanceCm < minOf(maxRange, NEAR_CM)

/** Near, and dark (or no light reading). */
internal fun isInPocket(proximityNear: Boolean, lux: Float?): Boolean = proximityNear && (lux == null || lux < DARK_LUX)

/** The route of one output: wired/USB headsets → WIRED; Bluetooth → the confirmed kind's route, or at most
 *  BT_HEADPHONES_UNCONFIRMED (class guess says headphones) else BT_UNKNOWN; built-in → null (the phone itself);
 *  anything else (USB/HDMI/dock/line out, hearing aid, broadcast, unknown types) → BT_UNKNOWN. */
internal fun deviceRoute(d: OutDev): Route? = when (d.type) {
  in WIRED_TYPES -> Route.WIRED
  in BUILTIN_TYPES -> null
  in BT_TYPES -> when (d.kind) {
    BtKind.HEADPHONES -> Route.BT_HEADPHONES
    BtKind.CAR -> Route.BT_CAR
    BtKind.SPEAKER -> Route.BT_SPEAKER
    null -> if (d.address != null && d.guessedHeadphones) Route.BT_HEADPHONES_UNCONFIRMED else Route.BT_UNKNOWN
  }
  else -> Route.BT_UNKNOWN
}

/** SPEAKER only when every output is built in. Otherwise we can't be sure which output plays, so the safest
 *  non-built-in route wins (wired does not beat a Bluetooth speaker next to it). */
internal fun routeFor(outputs: List<OutDev>): Route {
  val routes = outputs.mapNotNull(::deviceRoute)
  return if (routes.isEmpty()) Route.SPEAKER else safestRoute(routes)
}

/** API 33+: the devices media actually routes to; fall back to every output when that's unknown. */
internal fun <T> mediaDevices(forMedia: List<T>?, all: List<T>): List<T> = if (forMedia.isNullOrEmpty()) all else forMedia

/** Several Bluetooth outputs and no way to know which one plays: take the one that allows the least sound. */
internal fun safestRoute(routes: List<Route>): Route = routes.minBy {
  when (it) {
    Route.SPEAKER, Route.BT_SPEAKER, Route.BT_UNKNOWN -> 0
    Route.BT_HEADPHONES_UNCONFIRMED -> 1
    Route.BT_CAR -> 2 // Loud on Bold
    else -> 3
  }
}

/** A home BSSID → true. Otherwise the geofence verdict if younger than 6 h. Otherwise unknown. */
internal fun atHome(bssid: String?, home: Home?, geofence: Boolean?, geofenceAgeMs: Long): Boolean? {
  if (home == null) return null
  if (bssid != null && Prefs.normBssid(bssid) in home.bssids.map(Prefs::normBssid)) return true
  if (geofence != null && geofenceAgeMs in 0 until GEOFENCE_FRESH_MS) return geofence
  return null
}

/** Which signal [atHome] used: "bssid", "geofence" or "none" (unknown). Mirrors [atHome]. */
internal fun atHomeSource(bssid: String?, home: Home?, geofence: Boolean?, geofenceAgeMs: Long): String = when {
  home == null -> "none"
  bssid != null && Prefs.normBssid(bssid) in home.bssids.map(Prefs::normBssid) -> "bssid"
  geofence != null && geofenceAgeMs in 0 until GEOFENCE_FRESH_MS -> "geofence"
  else -> "none"
}

/** "02:00:00:00:00:00" is what Android returns without location access. */
internal fun cleanBssid(raw: String?): String? =
  raw?.takeIf { it.isNotBlank() && it != "02:00:00:00:00:00" }?.let(Prefs::normBssid)

internal fun ringerFrom(mode: Int): Ringer = when (mode) {
  AudioManager.RINGER_MODE_NORMAL -> Ringer.NORMAL
  AudioManager.RINGER_MODE_VIBRATE -> Ringer.VIBRATE
  else -> Ringer.SILENT
}

/** Anything but "all interruptions" (including unknown) counts as Do Not Disturb. */
internal fun isDnd(filter: Int): Boolean = filter != NotificationManager.INTERRUPTION_FILTER_ALL

/** In a call, in VoIP, ringing, screening or redirecting a call. */
internal fun isInCall(mode: Int): Boolean = mode != AudioManager.MODE_NORMAL && mode != AudioManager.MODE_INVALID &&
  mode != AudioManager.MODE_CURRENT

internal fun otherRecording(activeSessionIds: List<Int>, own: Set<Int>): Boolean = activeSessionIds.any { it !in own }

/** Accelerometer samples from before registration are stale (a cached value from earlier); proximity and
 *  light report on change, so their first (cached) value is the current one. */
internal fun acceptSample(type: Int, eventNs: Long, registeredNs: Long): Boolean =
  type != Sensor.TYPE_ACCELEROMETER || eventNs >= registeredNs

/** "Talkie open on screen" (spec §6.2): resumed, focused, screen on and unlocked. */
internal fun isAppVisible(resumed: Boolean, focused: Boolean, interactive: Boolean, keyguardLocked: Boolean): Boolean =
  resumed && focused && interactive && !keyguardLocked

/** Runs a system read; if it throws, logs and returns [quiet], the value that yields the quieter level. */
internal inline fun <T> safeRead(name: String, quiet: T, block: () -> T): T = try {
  block()
} catch (e: Exception) {
  WalkieLog.i("inputs", "$name read failed (${e.javaClass.simpleName}: ${e.message}); using $quiet")
  quiet
}
