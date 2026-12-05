package expo.modules.walkieservice

import android.annotation.SuppressLint
import android.app.NotificationManager
import android.bluetooth.BluetoothManager
import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.wifi.WifiManager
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

class InputsReader(ctx: Context, private val prefs: Prefs) {
  private val ctx = ctx.applicationContext

  fun read(): Inputs {
    val t0 = SystemClock.elapsedRealtime()
    val sensors = safeRead("sensors", quiet = null) { SensorSample.start(ctx) }

    val nm = ctx.getSystemService(NotificationManager::class.java)
    val am = ctx.getSystemService(AudioManager::class.java)
    val dnd = safeRead("dnd", quiet = true) { isDnd(nm.currentInterruptionFilter) }
    val inCall = safeRead("inCall", quiet = true) { isInCall(am.mode) }
    val otherRec = safeRead("otherRecording", quiet = true) {
      otherRecording(am.activeRecordingConfigurations.map { it.clientAudioSessionId }, OwnRecording.snapshot())
    }
    val ringer = safeRead("ringer", quiet = Ringer.SILENT) { ringerFrom(am.ringerMode) }
    val mediaZero = safeRead("mediaVolume", quiet = true) { am.getStreamVolume(AudioManager.STREAM_MUSIC) == 0 }
    var routeDetail = ""
    val route = safeRead("route", quiet = Route.BT_UNKNOWN) {
      val outs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
      routeDetail = outs.joinToString(",") { "${it.type}" + if (it.type in BT_TYPES) "@${it.address}" else "" }
      currentRoute(outs.map { it.type to it.address })
    }
    val bssid = safeRead("bssid", quiet = null) { currentBssid(ctx) }
    val home = prefs.home
    val geo = prefs.atHomeGeofenceState
    val nowMs = System.currentTimeMillis()
    val atHome = atHome(bssid, home, geo.atHome, nowMs - geo.atMs)
    val interactive = safeRead("interactive", quiet = false) { ctx.getSystemService(PowerManager::class.java).isInteractive }
    val appVisible = AppVisibility.foreground && interactive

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
        "atHome=$atHome fg=${AppVisibility.foreground} interactive=$interactive appVisible=$appVisible " +
        "override=${inputs.override} bold=${inputs.bold}",
    )
    return inputs
  }

  /** The route media would play through. Wired wins; several Bluetooth outputs → the safest of them. */
  private fun currentRoute(outs: List<Pair<Int, String?>>): Route {
    val types = outs.map { it.first }
    if (types.any { it in WIRED_TYPES }) return Route.WIRED
    val bt = outs.filter { it.first in BT_TYPES }
    if (bt.isEmpty()) return routeFor(types, null, null)
    return safestRoute(bt.map { (type, addr) ->
      val a = addr?.takeIf { it.isNotBlank() }?.let(::normBtAddress)
      routeFor(listOf(type), a, a?.let(prefs::btKind), a != null && guessFromClass(a))
    })
  }

  @SuppressLint("MissingPermission")
  private fun guessFromClass(address: String): Boolean = safeRead("btClass", quiet = false) {
    val adapter = ctx.getSystemService(BluetoothManager::class.java)?.adapter ?: return@safeRead false
    val cls = adapter.getRemoteDevice(address).bluetoothClass ?: return@safeRead false
    guessBtHeadphones(cls.majorDeviceClass, cls.deviceClass)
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
internal class SensorSample private constructor(
  private val sm: SensorManager,
  private val accel: Sensor?,
  private val prox: Sensor?,
  private val light: Sensor?,
) : SensorEventListener {
  private val latch = CountDownLatch(listOfNotNull(accel, prox, light).size)
  @Volatile private var z: Float? = null
  @Volatile private var proximity: Float? = null
  @Volatile private var lux: Float? = null

  override fun onSensorChanged(e: SensorEvent) {
    when (e.sensor.type) {
      Sensor.TYPE_ACCELEROMETER -> if (z == null) { z = e.values[2]; latch.countDown() }
      Sensor.TYPE_PROXIMITY -> if (proximity == null) { proximity = e.values[0]; latch.countDown() }
      Sensor.TYPE_LIGHT -> if (lux == null) { lux = e.values[0]; latch.countDown() }
    }
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

  /** Waits at most [budgetMs] for the samples still missing, then unregisters. Missing ones stay null. */
  fun finish(budgetMs: Long): SensorValues {
    try { latch.await(budgetMs.coerceAtLeast(0), TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
    try { sm.unregisterListener(this) } catch (_: Exception) {}
    val p = proximity
    return SensorValues(z, p, p?.let { isNear(it, prox?.maximumRange ?: 0f) }, lux)
  }

  companion object {
    private val thread by lazy { HandlerThread("walkie-sensors").apply { start() } }

    fun start(ctx: Context): SensorSample {
      val sm = ctx.getSystemService(SensorManager::class.java)
      val s = SensorSample(
        sm,
        sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER),
        sm.getDefaultSensor(Sensor.TYPE_PROXIMITY),
        sm.getDefaultSensor(Sensor.TYPE_LIGHT),
      )
      val h = Handler(thread.looper)
      listOfNotNull(s.accel, s.prox, s.light).forEach {
        sm.registerListener(s, it, SensorManager.SENSOR_DELAY_FASTEST, h)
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

/** Bluetooth media outputs. A BLE speaker is Bluetooth too: it must never read as the phone's own speaker. */
internal val BT_TYPES = setOf(
  AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
  AudioDeviceInfo.TYPE_BLE_HEADSET,
  AudioDeviceInfo.TYPE_BLE_SPEAKER,
)

/** Gravity mostly along −z: the screen faces the table. */
internal fun isFaceDown(z: Float): Boolean = z < FACE_DOWN_Z

internal fun isNear(distanceCm: Float, maxRange: Float): Boolean = distanceCm < minOf(maxRange, NEAR_CM)

/** Near, and dark (or no light reading). */
internal fun isInPocket(proximityNear: Boolean, lux: Float?): Boolean = proximityNear && (lux == null || lux < DARK_LUX)

/** Wired/USB headsets → WIRED. A Bluetooth output → the confirmed kind's route; unconfirmed → at most
 *  BT_HEADPHONES_UNCONFIRMED (if the class guess says headphones), else BT_UNKNOWN. Nothing else → SPEAKER. */
internal fun routeFor(types: List<Int>, btAddress: String?, kind: BtKind?, guessedHeadphones: Boolean = false): Route {
  if (types.any { it in WIRED_TYPES }) return Route.WIRED
  if (types.none { it in BT_TYPES }) return Route.SPEAKER
  return when (kind) {
    BtKind.HEADPHONES -> Route.BT_HEADPHONES
    BtKind.CAR -> Route.BT_CAR
    BtKind.SPEAKER -> Route.BT_SPEAKER
    null -> if (btAddress != null && guessedHeadphones) Route.BT_HEADPHONES_UNCONFIRMED else Route.BT_UNKNOWN
  }
}

/** Several Bluetooth outputs and no way to know which one plays: take the one that allows the least sound. */
internal fun safestRoute(routes: List<Route>): Route = routes.minBy {
  when (it) {
    Route.BT_SPEAKER, Route.BT_UNKNOWN -> 0
    Route.BT_HEADPHONES_UNCONFIRMED -> 1
    Route.BT_CAR -> 2 // Loud on Bold
    else -> 3
  }
}

/** A home BSSID → true. Otherwise the geofence verdict if younger than 6 h. Otherwise unknown. */
internal fun atHome(bssid: String?, home: Home?, geofence: Boolean?, geofenceAgeMs: Long): Boolean? {
  if (bssid != null && home != null && Prefs.normBssid(bssid) in home.bssids.map(Prefs::normBssid)) return true
  if (geofence != null && geofenceAgeMs in 0 until GEOFENCE_FRESH_MS) return geofence
  return null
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

/** Runs a system read; if it throws, logs and returns [quiet], the value that yields the quieter level. */
internal inline fun <T> safeRead(name: String, quiet: T, block: () -> T): T = try {
  block()
} catch (e: Exception) {
  WalkieLog.i("inputs", "$name read failed (${e.javaClass.simpleName}: ${e.message}); using $quiet")
  quiet
}
