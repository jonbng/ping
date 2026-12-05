package expo.modules.walkieservice

import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/** Asks "Is '{name}' headphones, a car or a speaker?" the first time a Bluetooth audio device with no kind
 *  connects (spec §6.6: right away, outside the one-a-day limit). Listens to both the A2DP connection state
 *  and ACL connects (the latter is reliably delivered to manifest receivers), so it may be called twice. */
class BtWatcher : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    WalkieLog.init(ctx)
    val device = device(intent) ?: return
    when (intent.action) {
      BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED ->
        if (intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1) != BluetoothProfile.STATE_CONNECTED) return
      BluetoothDevice.ACTION_ACL_CONNECTED ->
        if (safeRead("btClass", quiet = null) { device.bluetoothClass?.majorDeviceClass } != BluetoothClass.Device.Major.AUDIO_VIDEO) return
      else -> return
    }
    val address = safeRead("btAddress", quiet = null) { device.address } ?: return
    val prefs = Prefs.of(ctx)
    if (prefs.btKind(address) != null || prefs.btAsked(address)) return
    prefs.markBtAsked(address)
    val name = safeRead("btName", quiet = null) { device.name }?.takeIf { it.isNotBlank() } ?: "this device"
    WalkieLog.i("questions", "new Bluetooth audio device $address")
    Questions.askBtKind(ctx, address, name)
  }

  @Suppress("DEPRECATION")
  private fun device(intent: Intent): BluetoothDevice? =
    if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
    else intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
}
