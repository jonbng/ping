package expo.modules.walkieservice

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.time.LocalDateTime

// One-tap questions shown as notifications (spec §6.6): "Is '{device}' headphones, a car or a speaker?" and
// "Is this home?". Answers arrive in AnswerReceiver.

object Questions {
  private const val CHANNEL_ID = "questions"
  private const val HOME_NOTIFICATION_ID = 0x40E

  fun btText(name: String) = "Is '$name' headphones, a car or a speaker?"
  const val HOME_TEXT = "Is this home?"

  /** True if the question was posted. */
  fun askBtKind(ctx: Context, address: String, name: String): Boolean {
    val addr = normBtAddress(address)
    val id = btNotificationId(addr)
    fun answer(kind: BtKind, label: String) = NotificationCompat.Action(
      0, label,
      broadcast(ctx, id * 4 + kind.ordinal, Intent(AnswerReceiver.ACTION_BT)
        .putExtra(AnswerReceiver.EXTRA_ADDRESS, addr)
        .putExtra(AnswerReceiver.EXTRA_KIND, kind.name)
        .putExtra(AnswerReceiver.EXTRA_NOTIFICATION_ID, id)),
    )
    return post(ctx, id, btText(name)) {
      addAction(answer(BtKind.HEADPHONES, "Headphones"))
      addAction(answer(BtKind.CAR, "Car"))
      addAction(answer(BtKind.SPEAKER, "Speaker"))
    }
  }

  /** [lat]/[lon]: where the phone was when asked (null if no fix), so "Yes" tapped elsewhere still saves the
   *  right place. */
  fun askHome(ctx: Context, bssid: String, lat: Double?, lon: Double?) {
    fun intent(action: String) = Intent(action)
      .putExtra(AnswerReceiver.EXTRA_BSSID, bssid)
      .putExtra(AnswerReceiver.EXTRA_NOTIFICATION_ID, HOME_NOTIFICATION_ID)
      .apply { if (lat != null && lon != null) putExtra(AnswerReceiver.EXTRA_LAT, lat).putExtra(AnswerReceiver.EXTRA_LON, lon) }
    post(ctx, HOME_NOTIFICATION_ID, HOME_TEXT) {
      addAction(0, "Yes", broadcast(ctx, HOME_NOTIFICATION_ID * 4, intent(AnswerReceiver.ACTION_HOME_YES)))
      addAction(0, "No", broadcast(ctx, HOME_NOTIFICATION_ID * 4 + 1, intent(AnswerReceiver.ACTION_HOME_NO)))
    }
  }

  fun cancel(ctx: Context, id: Int) = NotificationManagerCompat.from(ctx).cancel(id)

  private fun btNotificationId(address: String) = "bt:$address".hashCode()

  private fun broadcast(ctx: Context, requestCode: Int, intent: Intent): PendingIntent =
    PendingIntent.getBroadcast(
      ctx, requestCode, intent.setClass(ctx, AnswerReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun post(ctx: Context, id: Int, text: String, actions: NotificationCompat.Builder.() -> Unit): Boolean {
    val nm = NotificationManagerCompat.from(ctx)
    if (!nm.areNotificationsEnabled()) {
      WalkieLog.i("questions", "notifications disabled; not asking \"$text\"")
      return false
    }
    val sys = ctx.getSystemService(NotificationManager::class.java)
    if (sys.getNotificationChannel(CHANNEL_ID) == null) {
      sys.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Questions", NotificationManager.IMPORTANCE_DEFAULT))
    }
    val n = NotificationCompat.Builder(ctx, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle(text)
      .setAutoCancel(true)
      .apply(actions)
      .build()
    return try {
      nm.notify(id, n)
      WalkieLog.i("questions", "asked \"$text\"")
      true
    } catch (e: SecurityException) {
      WalkieLog.i("questions", "notify refused: ${e.message}")
      false
    }
  }
}

class AnswerReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    WalkieLog.init(ctx)
    val prefs = Prefs.of(ctx)
    Questions.cancel(ctx, intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0))
    when (intent.action) {
      ACTION_BT -> {
        val addr = intent.getStringExtra(EXTRA_ADDRESS) ?: return
        val kind = BtKind.entries.firstOrNull { it.name == intent.getStringExtra(EXTRA_KIND) } ?: return
        prefs.setBtKind(addr, kind)
        WalkieLog.i("questions", "bluetooth $addr is $kind")
      }
      ACTION_HOME_NO -> {
        val bssid = intent.getStringExtra(EXTRA_BSSID) ?: return
        prefs.declineHome(bssid)
        WalkieLog.i("questions", "not home; won't ask about this Wi-Fi again")
      }
      ACTION_HOME_YES -> {
        val bssid = intent.getStringExtra(EXTRA_BSSID) ?: return
        if (intent.hasExtra(EXTRA_LAT) && intent.hasExtra(EXTRA_LON)) {
          HomeSetup.saveHome(ctx, intent.getDoubleExtra(EXTRA_LAT, 0.0), intent.getDoubleExtra(EXTRA_LON, 0.0), setOf(bssid))
        } else if (currentBssid(ctx) == Prefs.normBssid(bssid)) {
          val pending = goAsync()
          HomeSetup.markHomeHere(ctx) { pending.finish() }
        } else {
          // No fix from the night and we're elsewhere now: ask again on a later night rather than guess.
          WalkieLog.i("questions", "home yes without a location; will ask again")
        }
      }
    }
  }

  companion object {
    const val ACTION_BT = "expo.modules.walkieservice.ANSWER_BT"
    const val ACTION_HOME_YES = "expo.modules.walkieservice.ANSWER_HOME_YES"
    const val ACTION_HOME_NO = "expo.modules.walkieservice.ANSWER_HOME_NO"
    const val EXTRA_ADDRESS = "address"
    const val EXTRA_KIND = "kind"
    const val EXTRA_BSSID = "bssid"
    const val EXTRA_LAT = "lat"
    const val EXTRA_LON = "lon"
    const val EXTRA_NOTIFICATION_ID = "notificationId"
  }
}

// ---------- Pure helpers (tested) ----------

/** The date the night started on: the night whose sleep window contains [now]; outside any window, a time
 *  before noon belongs to the night before. */
fun nightKey(now: LocalDateTime, s: SleepWindows): String {
  val d = now.toLocalDate()
  val night = listOf(d.minusDays(1), d).firstOrNull { n ->
    val (start, end) = sleepInterval(n, s)
    !now.isBefore(start) && now.isBefore(end)
  } ?: if (now.hour < 12) d.minusDays(1) else d
  return night.toString()
}

/** The next night check: [NIGHT_CHECK_AFTER_MIN] after a sleep window starts, strictly after [now]. */
fun nextNightCheck(now: LocalDateTime, s: SleepWindows): LocalDateTime {
  val d = now.toLocalDate()
  return (-1L..8L).asSequence()
    .map { sleepInterval(d.plusDays(it), s).first.plusMinutes(NIGHT_CHECK_AFTER_MIN) }
    .filter { it.isAfter(now) }
    .min()
}

const val NIGHT_CHECK_AFTER_MIN = 60L

/** Asks about a Bluetooth device once: only if it has no kind and wasn't asked, and it counts as asked only
 *  once [post] succeeded (notifications off → asked again on the next connect). */
fun askBtOnce(prefs: Prefs, address: String, post: () -> Boolean): Boolean {
  if (prefs.btKind(address) != null || prefs.btAsked(address)) return false
  if (!post()) return false
  prefs.markBtAsked(address)
  return true
}

fun shouldAskHome(home: Home?, nightsSeen: Int, declined: Boolean): Boolean =
  home == null && nightsSeen >= 2 && !declined
