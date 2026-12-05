package expo.modules.walkieservice

import android.bluetooth.BluetoothClass

/** First guess from the Bluetooth device class (spec §7: often wrong, so the user confirms it once).
 *  Only classes that clearly mean "worn on the head" count; anything else is not headphones. */
fun guessBtHeadphones(major: Int, deviceClass: Int): Boolean =
  major == BluetoothClass.Device.Major.AUDIO_VIDEO && deviceClass in HEADPHONE_CLASSES

private val HEADPHONE_CLASSES = setOf(
  BluetoothClass.Device.AUDIO_VIDEO_HEADPHONES,
  BluetoothClass.Device.AUDIO_VIDEO_WEARABLE_HEADSET,
  BluetoothClass.Device.AUDIO_VIDEO_HANDSFREE,
)

/** Bluetooth addresses are keyed uppercase (BluetoothDevice.getAddress() and AudioDeviceInfo agree on that). */
fun normBtAddress(a: String): String = a.uppercase()
