package expo.modules.walkieservice

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

/** Battery-optimization status + deep link to exempt the app (spec §6.3). */
object BatteryOptimization {
  fun status(ctx: Context): String {
    val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return "unknown"
    return if (pm.isIgnoringBatteryOptimizations(ctx.packageName)) "exempt" else "optimized"
  }

  /** Opens the system "allow unrestricted battery" prompt, falling back to the full list screen. */
  @SuppressLint("BatteryLife") // a walkie-talkie is an accepted use case for this prompt
  fun openSettings(ctx: Context) {
    val direct = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}"))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
      ctx.startActivity(direct)
    } catch (_: Exception) {
      ctx.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
  }
}
