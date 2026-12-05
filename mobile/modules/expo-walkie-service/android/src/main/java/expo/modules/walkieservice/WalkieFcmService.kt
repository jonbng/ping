package expo.modules.walkieservice

import android.content.Intent
import android.os.SystemClock
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/**
 * Cold-wake entry point. Runs in a process where JS may never have booted, so it only uses Prefs.
 * Starting a foreground service from the background is allowed while handling a high-priority message.
 */
class WalkieFcmService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    val at = SystemClock.elapsedRealtime()
    WalkieLog.init(this)
    val d = message.data
    if (d["type"] == "missed") {
      val senderId = d["senderId"] ?: return WalkieLog.i("fcm", "missed message without senderId ignored")
      MissedNotifier.post(this, senderId, d["senderName"] ?: "Someone", d["count"]?.toIntOrNull() ?: 1)
      return
    }
    val msgId = d["msgId"] ?: return WalkieLog.i("fcm", "message without msgId ignored")
    WalkieLog.i("fcm", "wake $msgId priority=${message.priority} original=${message.originalPriority}")
    if (message.priority != RemoteMessage.PRIORITY_HIGH) {
      WalkieLog.i("fcm", "WARNING: delivered at normal priority; foreground start may be refused")
    }
    // Start connecting to the relay now, in parallel with the foreground service starting up (spec A2).
    Prefs.of(this).config?.let { cfg ->
      try {
        EarlyRx.begin(cfg, msgId, at)
      } catch (e: Exception) {
        WalkieLog.i("fcm", "early rx failed (service will connect): ${e.message}")
      }
    }
    try {
      WalkieService.start(
        this,
        Intent(WalkieService.ACTION_RX)
          .putExtra(WalkieService.EXTRA_MSG_ID, msgId)
          .putExtra(WalkieService.EXTRA_FROM, d["senderId"] ?: "?") // "from" is reserved by FCM
          .putExtra(WalkieService.EXTRA_SENDER_NAME, d["senderName"] ?: "Someone")
          .putExtra(WalkieService.EXTRA_AT, at),
      )
    } catch (e: Exception) {
      WalkieLog.i("fcm", "could not start service: ${e.javaClass.simpleName}: ${e.message}")
      EarlyRx.discard(msgId)
    }
  }

  override fun onNewToken(token: String) {
    WalkieLog.init(this)
    val cfg = Prefs.of(this).config ?: return WalkieLog.i("fcm", "new token but not configured yet")
    WalkieLog.i("fcm", "new token; re-registering")
    RelayClient(cfg).post(
      "/register",
      JSONObject().put("deviceId", cfg.deviceId).put("platform", "android").put("token", token),
    )
  }
}
