package expo.modules.walkieservice

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import androidx.core.content.ContextCompat
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

// Home (spec §6.2 rule 3, §6.6, §6.8): the saved BSSIDs plus a 100 m geofence. The geofence verdict is
// written by GeofenceReceiver; InputsReader only reads Prefs, so the wake path never waits on location.

const val HOME_RADIUS_M = 100f

object HomeSetup {
  private const val GEOFENCE_ID = "home"
  private const val FIX_TIMEOUT_MS = 8_000L // fits inside a receiver's goAsync() window

  /** One high-accuracy fix plus the current BSSID → Prefs.home, then the geofence. [done] gets false
   *  without fine location or a good enough fix (nothing is saved: the caller asks again later). Never throws. */
  fun markHomeHere(ctx: Context, done: (Boolean) -> Unit) {
    currentLocation(ctx) { loc ->
      if (loc == null) {
        WalkieLog.i("home", "mark home: no usable location fix")
        done(false)
      } else {
        saveHome(ctx, loc.latitude, loc.longitude, setOfNotNull(currentBssid(ctx)))
        done(true)
      }
    }
  }

  /** Saves home (merged with the old one if it's the same place) and registers the geofence. It never says
   *  "at home" itself: that comes from the geofence's initial trigger or a home BSSID at wake. */
  fun saveHome(ctx: Context, lat: Double, lon: Double, bssids: Set<String>) {
    val prefs = Prefs.of(ctx)
    saveHomeInto(prefs, lat, lon, bssids, System.currentTimeMillis()) { home, done -> registerGeofence(ctx, home, done) }
    prefs.home?.let { WalkieLog.i("home", "home saved: ${it.bssids.size} Wi-Fi access point(s), radius ${it.radiusM} m") }
  }

  /** After boot, an app update or app open: Play services forgets geofences on reboot. A failure leaves the
   *  geofence verdict unknown. */
  fun reregister(ctx: Context) {
    val prefs = Prefs.of(ctx)
    val home = prefs.home ?: return
    registerGeofence(ctx, home) { ok -> if (!ok) prefs.setAtHomeGeofence(null, System.currentTimeMillis()) }
  }

  /** [done] gets true once Play services accepted the geofence; its initial trigger then reports in/out. */
  @SuppressLint("MissingPermission")
  private fun registerGeofence(ctx: Context, home: Home, done: (Boolean) -> Unit) {
    if (!granted(ctx, Manifest.permission.ACCESS_FINE_LOCATION)) {
      WalkieLog.i("home", "no fine location: geofence not registered")
      done(false)
      return
    }
    try {
      val fence = Geofence.Builder()
        .setRequestId(GEOFENCE_ID)
        .setCircularRegion(home.lat, home.lon, home.radiusM)
        .setExpirationDuration(Geofence.NEVER_EXPIRE)
        .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT)
        .build()
      val req = GeofencingRequest.Builder()
        .setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER or GeofencingRequest.INITIAL_TRIGGER_EXIT)
        .addGeofence(fence)
        .build()
      LocationServices.getGeofencingClient(ctx).addGeofences(req, geofenceIntent(ctx))
        .addOnSuccessListener { WalkieLog.i("home", "geofence registered"); done(true) }
        .addOnFailureListener { WalkieLog.i("home", "geofence failed: ${it.message}"); done(false) }
    } catch (e: Exception) {
      WalkieLog.i("home", "geofence failed: ${e.message}")
      done(false)
    }
  }

  // Mutable: Play services fills in the geofencing event.
  private fun geofenceIntent(ctx: Context) = PendingIntent.getBroadcast(
    ctx, 0, Intent(ctx, GeofenceReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
  )

  /** One high-accuracy fix (at most [FIX_TIMEOUT_MS]), good to [MAX_FIX_ACCURACY_M]. null without fine
   *  location, on failure, timeout or a poor fix. */
  @SuppressLint("MissingPermission")
  fun currentLocation(ctx: Context, done: (Location?) -> Unit) {
    if (!granted(ctx, Manifest.permission.ACCESS_FINE_LOCATION)) {
      done(null)
      return
    }
    try {
      val req = CurrentLocationRequest.Builder()
        .setPriority(Priority.PRIORITY_HIGH_ACCURACY)
        .setDurationMillis(FIX_TIMEOUT_MS)
        .build()
      LocationServices.getFusedLocationProviderClient(ctx).getCurrentLocation(req, null)
        .addOnCompleteListener { t ->
          val loc = if (t.isSuccessful) t.result else null
          if (loc != null && !isUsableFix(loc.hasAccuracy(), loc.accuracy)) {
            WalkieLog.i("home", "location fix too coarse (${if (loc.hasAccuracy()) "${loc.accuracy} m" else "no accuracy"})")
            done(null)
          } else done(loc)
        }
    } catch (e: Exception) {
      WalkieLog.i("home", "location failed: ${e.message}")
      done(null)
    }
  }

  private fun granted(ctx: Context, p: String) = ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED
}

class GeofenceReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    WalkieLog.init(ctx)
    val ev = GeofencingEvent.fromIntent(intent) ?: return
    // Errors (GEOFENCE_NOT_AVAILABLE: location turned off, the fence is gone) make the verdict unknown.
    if (ev.hasError()) WalkieLog.i("home", "geofence error ${ev.errorCode}")
    val inside = geofenceAtHome(ev.hasError(), ev.geofenceTransition)
    val prefs = Prefs.of(ctx)
    prefs.setAtHomeGeofence(inside, System.currentTimeMillis())
    // "Quiet until I'm home" ends on arrival.
    if (inside == true && prefs.clearOverrideIf { clearsQuietUntilHome(it, atHome = true) }) {
      WalkieLog.i("override", "quiet until home cleared (geofence)")
      OverrideTile.requestUpdate(ctx)
    }
    WalkieLog.i("home", "geofence: ${when (inside) { true -> "entered"; false -> "left"; null -> "unknown" }} home")
  }
}

/** Part 1's way to find home without onboarding (spec §6.6 step 2): a daily alarm an hour into the sleep
 *  window records the Wi-Fi; after two nights on the same one, ask "Is this home?". */
object NightCheck {
  fun schedule(ctx: Context) {
    val prefs = Prefs.of(ctx)
    val pi = PendingIntent.getBroadcast(
      ctx, 0, Intent(ctx, NightCheckReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val am = ctx.getSystemService(AlarmManager::class.java)
    if (prefs.home != null) {
      am.cancel(pi)
      return
    }
    val at = nextNightCheck(LocalDateTime.now(), prefs.sleep)
    val atMs = at.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
    // Inexact is fine: any time well inside the window works, and it costs no exact-alarm permission.
    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi)
    WalkieLog.i("home", "night check scheduled for $at")
  }
}

class NightCheckReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    WalkieLog.init(ctx)
    val prefs = Prefs.of(ctx)
    try { NightCheck.schedule(ctx) } catch (e: Exception) { WalkieLog.i("home", "night check reschedule failed: ${e.message}") }
    if (prefs.home != null) return
    val now = LocalDateTime.now()
    if (!inSleep(now, prefs.sleep)) {
      WalkieLog.i("home", "night check fired outside the sleep window; skipped")
      return
    }
    val bssid = currentBssid(ctx)
    if (bssid == null) {
      WalkieLog.i("home", "night check: no Wi-Fi BSSID")
      return
    }
    prefs.nightBssidSeen(bssid, nightKey(now, prefs.sleep))
    val nights = prefs.nightsSeen(bssid)
    WalkieLog.i("home", "night check: same Wi-Fi on $nights night(s)")
    if (!shouldAskHome(prefs.home, nights, prefs.homeDeclined(bssid))) return
    val pending = goAsync()
    HomeSetup.currentLocation(ctx) { loc ->
      try { Questions.askHome(ctx, bssid, loc?.latitude, loc?.longitude) } finally { pending.finish() }
    }
  }
}

/** Re-registers the geofence and the night check, which don't survive a reboot (or an app update). */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    WalkieLog.init(ctx)
    WalkieLog.i("home", "${intent.action}: re-registering home geofence, night check and sleep sampling")
    try {
      HomeSetup.reregister(ctx)
      NightCheck.schedule(ctx)
      SleepLearner.schedule(ctx)
    } catch (e: Exception) {
      WalkieLog.i("home", "re-register failed: ${e.message}")
    }
  }
}

// ---------- Pure helpers (tested) ----------

private const val SAME_HOME_M = 200.0
const val MAX_FIX_ACCURACY_M = 50f

/** Saves the merged home and clears any old geofence verdict, then registers; a failed registration leaves
 *  it unknown. Never writes "at home". */
internal fun saveHomeInto(
  prefs: Prefs, lat: Double, lon: Double, bssids: Set<String>, nowMs: Long,
  register: (Home, (Boolean) -> Unit) -> Unit,
) {
  prefs.home = mergeHome(prefs.home, lat, lon, bssids)
  val home = prefs.home ?: return // rejected as invalid (logged by Prefs)
  prefs.setAtHomeGeofence(null, nowMs)
  register(home) { ok -> if (!ok) prefs.setAtHomeGeofence(null, nowMs) }
}

/** A fix is good enough for a 100 m home only with a known accuracy of at most 50 m. */
fun isUsableFix(hasAccuracy: Boolean, accuracyM: Float): Boolean = hasAccuracy && accuracyM <= MAX_FIX_ACCURACY_M

/** A geofence event's verdict: enter → true, exit → false, an error or anything else → unknown (null). */
fun geofenceAtHome(hasError: Boolean, transition: Int): Boolean? = when {
  hasError -> null
  transition == Geofence.GEOFENCE_TRANSITION_ENTER -> true
  transition == Geofence.GEOFENCE_TRANSITION_EXIT -> false
  else -> null
}

/** Marking home again near the old one adds the new access points; far away, it replaces home. */
fun mergeHome(old: Home?, lat: Double, lon: Double, bssids: Set<String>): Home =
  if (old != null && distanceM(old.lat, old.lon, lat, lon) <= SAME_HOME_M) Home(lat, lon, HOME_RADIUS_M, old.bssids + bssids)
  else Home(lat, lon, HOME_RADIUS_M, bssids)

internal fun distanceM(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
  val r = 6_371_000.0
  val dLat = Math.toRadians(lat2 - lat1)
  val dLon = Math.toRadians(lon2 - lon1)
  val a = sin(dLat / 2).pow(2) + cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLon / 2).pow(2)
  return 2 * r * asin(sqrt(a))
}
