package expo.modules.walkieservice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * The held notification's delete intent: the user dismissed it, so the next held message starts the count
 * again ("{name} is talking" rather than "4 messages from {name}"). Must be registered in the manifest
 * (exported="false").
 */
class HeldReset : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    if (intent.action != ACTION) return
    val friendId = intent.getStringExtra(EXTRA_FRIEND_ID) ?: return
    Prefs.of(ctx).setHeldCount(friendId, 0)
  }

  companion object {
    const val ACTION = "expo.modules.walkieservice.HELD_RESET"
    const val EXTRA_FRIEND_ID = "friendId"
  }
}
