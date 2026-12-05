package expo.modules.walkieservice

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/** Part 1 copy (spec §6.4; part 2 switches to "lift to listen"). */
fun heldText(name: String, count: Int): String =
  if (count <= 1) "$name is talking · tap to listen" else "$count messages from $name"

fun heldLink(friendId: String): String = "talkie://friend/$friendId?replay=latest"

/** One notification per friend (updated in place) for messages that were held instead of played (spec §6.4). */
object HeldNotifier {
  private const val CHANNEL_ID = "held"
  /** Keeps held ids apart from MissedNotifier's (both key on the friend id). */
  private fun notificationId(friendId: String) = "held:$friendId".hashCode()

  /** Counts one more held message from [friendId] (Prefs.heldCount) and posts or updates the notification. */
  fun onHeld(ctx: Context, prefs: Prefs, friendId: String, name: String) {
    val count = prefs.heldCount(friendId) + 1
    prefs.setHeldCount(friendId, count)
    post(ctx, friendId, name, count)
  }

  /** Cancels the notification and resets the count, e.g. when the user opens that friend in the app. */
  fun clear(ctx: Context, friendId: String) {
    Prefs.of(ctx).setHeldCount(friendId, 0)
    try { NotificationManagerCompat.from(ctx).cancel(notificationId(friendId)) } catch (_: Exception) {}
  }

  fun post(ctx: Context, friendId: String, name: String, count: Int) {
    val nm = NotificationManagerCompat.from(ctx)
    if (!nm.areNotificationsEnabled()) {
      WalkieLog.i("held", "notifications disabled; skipping held notification for $friendId")
      return
    }
    val sys = ctx.getSystemService(NotificationManager::class.java)
    if (sys.getNotificationChannel(CHANNEL_ID) == null) {
      // The knock or buzz already got the user's attention: the notification itself stays silent.
      val ch = NotificationChannel(CHANNEL_ID, "Held messages", NotificationManager.IMPORTANCE_DEFAULT).apply {
        setSound(null, null)
        enableVibration(false)
      }
      sys.createNotificationChannel(ch)
    }
    val id = notificationId(friendId)
    val open = Intent(Intent.ACTION_VIEW, Uri.parse(heldLink(friendId)))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val content = PendingIntent.getActivity(ctx, id, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val reset = Intent(ctx, HeldReset::class.java)
      .setAction(HeldReset.ACTION)
      .putExtra(HeldReset.EXTRA_FRIEND_ID, friendId)
    val delete = PendingIntent.getBroadcast(ctx, id, reset, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val n = NotificationCompat.Builder(ctx, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle(heldText(name, count))
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setAutoCancel(true)
      .setContentIntent(content)
      .setDeleteIntent(delete)
      .build()
    try {
      nm.notify(id, n)
    } catch (e: SecurityException) {
      WalkieLog.i("held", "notify refused: ${e.message}")
    }
  }
}
