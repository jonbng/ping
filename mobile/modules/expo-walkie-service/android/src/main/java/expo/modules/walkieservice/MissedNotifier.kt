package expo.modules.walkieservice

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

fun missedText(senderName: String, count: Int): String =
  if (count <= 1) "Missed message from $senderName" else "$count missed messages from $senderName"

/**
 * How a missed message announces itself (sound IDs spec §5.4): never louder than the sender's sound ID. Loud
 * becomes the sound ID; Buzz and Silent stay as they are.
 */
fun missedLevel(d: Decision): Level = if (d.level == Level.LOUD) Level.SOUND_ID else d.level

/** The decision record for a missed push: like a wake's, marked with kind "missed". */
fun missedDecisionJson(senderId: String, nowMs: Long, i: Inputs?, d: Decision, readMs: Long): JSONObject =
  decisionJson("missed:$senderId:$nowMs", i, d, readMs).put("kind", "missed").put("from", senderId)

/** Posts one notification per sender (updated in place) for voice messages that couldn't play live. */
object MissedNotifier {
  /** Silent: the sender's sound ID or buzz plays first (sound IDs spec §5.4). A channel's sound can't change. */
  const val CHANNEL_ID = "missed-v2"
  private const val OLD_CHANNEL_ID = "missed"

  fun post(ctx: Context, senderId: String, senderName: String, count: Int) {
    val nm = NotificationManagerCompat.from(ctx)
    if (!nm.areNotificationsEnabled()) {
      WalkieLog.i("missed", "notifications disabled; skipping missed notification for $senderId")
      return
    }
    val sys = ctx.getSystemService(NotificationManager::class.java)
    if (sys.getNotificationChannel(CHANNEL_ID) == null) {
      val ch = NotificationChannel(CHANNEL_ID, "Missed messages", NotificationManager.IMPORTANCE_DEFAULT).apply {
        setSound(null, null)
        enableVibration(false)
      }
      sys.createNotificationChannel(ch)
      try { sys.deleteNotificationChannel(OLD_CHANNEL_ID) } catch (_: Exception) {}
    }
    val open = Intent(Intent.ACTION_VIEW, Uri.parse("talkie://friend/$senderId"))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val pi = PendingIntent.getActivity(ctx, senderId.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val n = NotificationCompat.Builder(ctx, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle(missedText(senderName, count))
      .setAutoCancel(true)
      .setContentIntent(pi)
      .build()
    try {
      nm.notify(senderId.hashCode(), n)
    } catch (e: SecurityException) {
      WalkieLog.i("missed", "notify refused: ${e.message}")
    }
  }
}
