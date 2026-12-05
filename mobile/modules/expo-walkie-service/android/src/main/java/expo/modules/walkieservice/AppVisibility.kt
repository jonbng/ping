package expo.modules.walkieservice

import android.app.Activity
import java.lang.ref.WeakReference

/** Whether a Talkie activity is resumed, and which one. Set by WalkieModule; a cold wake process means false.
 *  InputsReader also requires window focus, the screen on and the keyguard unlocked (spec §6.2). */
object AppVisibility {
  @Volatile var foreground: Boolean = false
    private set
  @Volatile private var activity: WeakReference<Activity>? = null

  fun resumed(a: Activity?) {
    activity = a?.let { WeakReference(it) }
    foreground = a != null
  }

  fun paused() {
    foreground = false
    activity = null
  }

  /** The resumed activity's window has input focus (no shade, dialog or other window over it). A plain field
   *  read, safe enough off the main thread; false when unknown. */
  fun hasFocus(): Boolean = try { activity?.get()?.hasWindowFocus() == true } catch (_: Exception) { false }
}
