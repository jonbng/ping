package expo.modules.walkieservice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import androidx.core.content.ContextCompat

/**
 * Watches the audio outputs while a message plays out loud (spec §6.5): any device added or removed, and
 * ACTION_AUDIO_BECOMING_NOISY (headphones about to fall back to the speaker). [onChange] runs on [handler]'s
 * thread with noisy = true for the latter. The device callback also fires once at [start] with the current
 * devices. [stop] is idempotent; never throws.
 */
class RouteWatch(ctx: Context, private val handler: Handler, private val onChange: (noisy: Boolean) -> Unit) {
  private val ctx = ctx.applicationContext
  private val am = this.ctx.getSystemService(AudioManager::class.java)
  private var started = false

  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = onChange(false)
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = onChange(false)
  }

  private val noisy = object : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
      if (i.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) onChange(true)
    }
  }

  @Synchronized fun start() {
    if (started) return
    started = true
    try { am.registerAudioDeviceCallback(devices, handler) } catch (e: Exception) { WalkieLog.i("route", "device callback failed: ${e.message}") }
    try {
      // A protected system broadcast: delivered to a non-exported receiver.
      ContextCompat.registerReceiver(ctx, noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), null, handler, ContextCompat.RECEIVER_NOT_EXPORTED)
    } catch (e: Exception) {
      WalkieLog.i("route", "noisy receiver failed: ${e.message}")
    }
  }

  @Synchronized fun stop() {
    if (!started) return
    started = false
    try { am.unregisterAudioDeviceCallback(devices) } catch (_: Exception) {}
    try { ctx.unregisterReceiver(noisy) } catch (_: Exception) {}
  }
}
