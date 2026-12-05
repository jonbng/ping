package expo.modules.walkieservice

import android.app.NotificationManager
import android.bluetooth.BluetoothClass
import android.media.AudioDeviceInfo
import android.media.AudioManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InputsReaderTest {
  private val HOUR = 3_600_000L
  private val home = Home(55.0, 12.0, 100f, setOf("aa:bb:cc:dd:ee:ff"))

  @Test fun faceDownThreshold() {
    assertTrue(isFaceDown(-9.8f))
    assertTrue(isFaceDown(-7.01f))
    assertFalse(isFaceDown(-7.0f))
    assertFalse(isFaceDown(0f))
    assertFalse(isFaceDown(9.8f)) // face up
  }

  @Test fun pocketNeedsNearAndDark() {
    assertTrue(isInPocket(true, 0f))
    assertTrue(isInPocket(true, 9.9f))
    assertTrue(isInPocket(true, null)) // no light sensor: proximity alone
    assertFalse(isInPocket(true, 10f))
    assertFalse(isInPocket(true, 300f))
    assertFalse(isInPocket(false, 0f))
    assertFalse(isInPocket(false, null))
  }

  @Test fun proximityNearIsBelowRange() {
    assertTrue(isNear(0f, 5f))
    assertFalse(isNear(5f, 5f))
    // A sensor with a large max range still means "near" only under 5 cm.
    assertFalse(isNear(8f, 10f))
    assertTrue(isNear(1f, 10f))
  }

  private fun d(type: Int, addr: String? = null, kind: BtKind? = null, guess: Boolean = false) = OutDev(type, addr, kind, guess)
  private val spk = d(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
  private val ear = d(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)

  @Test fun wiredIsWired() {
    assertEquals(Route.WIRED, routeFor(listOf(spk, d(AudioDeviceInfo.TYPE_WIRED_HEADPHONES))))
    assertEquals(Route.WIRED, routeFor(listOf(spk, d(AudioDeviceInfo.TYPE_WIRED_HEADSET))))
    assertEquals(Route.WIRED, routeFor(listOf(spk, d(AudioDeviceInfo.TYPE_USB_HEADSET))))
    // Wired next to confirmed Bluetooth headphones: headphones either way.
    assertEquals(Route.WIRED, routeFor(listOf(d(AudioDeviceInfo.TYPE_WIRED_HEADSET), d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA", BtKind.HEADPHONES))))
  }

  @Test fun builtInOnlyIsSpeaker() {
    assertEquals(Route.SPEAKER, routeFor(listOf(spk, ear)))
    assertEquals(Route.SPEAKER, routeFor(listOf(spk, ear, d(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE),
      d(AudioDeviceInfo.TYPE_TELEPHONY), d(AudioDeviceInfo.TYPE_REMOTE_SUBMIX))))
    assertEquals(Route.SPEAKER, routeFor(emptyList()))
  }

  @Test fun wiredPlusBtSpeakerIsNotHeadphones() {
    // We can't be sure which one plays: the safest wins, wired doesn't.
    assertEquals(Route.BT_SPEAKER, routeFor(listOf(spk, d(AudioDeviceInfo.TYPE_WIRED_HEADPHONES), d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA", BtKind.SPEAKER))))
    assertEquals(Route.BT_UNKNOWN, routeFor(listOf(d(AudioDeviceInfo.TYPE_WIRED_HEADSET), d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA"))))
    assertEquals(Route.BT_UNKNOWN, routeFor(listOf(d(AudioDeviceInfo.TYPE_USB_HEADSET), d(AudioDeviceInfo.TYPE_HDMI))))
  }

  @Test fun externalOutputIsNotSpeaker() {
    for (t in listOf(
      AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_ACCESSORY, AudioDeviceInfo.TYPE_DOCK,
      AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_LINE_ANALOG,
      AudioDeviceInfo.TYPE_LINE_DIGITAL, AudioDeviceInfo.TYPE_AUX_LINE, AudioDeviceInfo.TYPE_HEARING_AID,
      AudioDeviceInfo.TYPE_BLE_BROADCAST, 9999,
    )) assertEquals("type $t", Route.BT_UNKNOWN, routeFor(listOf(spk, d(t))))
  }

  @Test fun confirmedBtUsesKind() {
    fun a2dp(kind: BtKind?, guess: Boolean = false) = routeFor(listOf(spk, d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA", kind, guess)))
    assertEquals(Route.BT_HEADPHONES, a2dp(BtKind.HEADPHONES))
    assertEquals(Route.BT_CAR, a2dp(BtKind.CAR))
    assertEquals(Route.BT_SPEAKER, a2dp(BtKind.SPEAKER))
    // The confirmed kind wins over the class guess.
    assertEquals(Route.BT_SPEAKER, a2dp(BtKind.SPEAKER, guess = true))
    assertEquals(Route.BT_HEADPHONES, routeFor(listOf(d(AudioDeviceInfo.TYPE_BLE_HEADSET, "AA", BtKind.HEADPHONES))))
  }

  @Test fun unconfirmedBtGuessedHeadphonesIsUnconfirmed() {
    assertEquals(Route.BT_HEADPHONES_UNCONFIRMED, routeFor(listOf(d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA", null, true))))
    assertEquals(Route.BT_UNKNOWN, routeFor(listOf(d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, "AA", null, false))))
    // No address (permission missing): unknown, never headphones.
    assertEquals(Route.BT_UNKNOWN, routeFor(listOf(d(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, null, null, true))))
    // A BLE speaker is a Bluetooth route, not the phone's speaker.
    assertEquals(Route.BT_UNKNOWN, routeFor(listOf(d(AudioDeviceInfo.TYPE_BLE_SPEAKER, "AA"))))
  }

  @Test fun safestRouteWinsWhenSeveralBtDevices() {
    assertEquals(Route.BT_SPEAKER, safestRoute(listOf(Route.BT_HEADPHONES, Route.BT_SPEAKER)))
    assertEquals(Route.BT_UNKNOWN, safestRoute(listOf(Route.BT_UNKNOWN, Route.BT_CAR)))
    assertEquals(Route.BT_HEADPHONES_UNCONFIRMED, safestRoute(listOf(Route.BT_HEADPHONES, Route.BT_HEADPHONES_UNCONFIRMED)))
    assertEquals(Route.BT_HEADPHONES, safestRoute(listOf(Route.BT_HEADPHONES)))
    assertEquals(Route.BT_CAR, safestRoute(listOf(Route.WIRED, Route.BT_CAR)))
  }

  @Test fun actualMediaRouteBeatsTheOutputList() {
    assertEquals(listOf(1), mediaDevices(listOf(1), listOf(1, 2, 3)))
    assertEquals(listOf(1, 2, 3), mediaDevices(emptyList(), listOf(1, 2, 3)))
    assertEquals(listOf(1, 2, 3), mediaDevices(null, listOf(1, 2, 3)))
  }

  @Test fun accelerometerSampleMustBeFresh() {
    assertFalse(acceptSample(android.hardware.Sensor.TYPE_ACCELEROMETER, eventNs = 99, registeredNs = 100))
    assertTrue(acceptSample(android.hardware.Sensor.TYPE_ACCELEROMETER, eventNs = 100, registeredNs = 100))
    // Proximity and light report on change: their cached first value is fine.
    assertTrue(acceptSample(android.hardware.Sensor.TYPE_PROXIMITY, eventNs = 1, registeredNs = 100))
    assertTrue(acceptSample(android.hardware.Sensor.TYPE_LIGHT, eventNs = 1, registeredNs = 100))
  }

  @Test fun appVisibleNeedsResumedFocusedScreenOnUnlocked() {
    assertTrue(isAppVisible(resumed = true, focused = true, interactive = true, keyguardLocked = false))
    assertFalse(isAppVisible(resumed = false, focused = true, interactive = true, keyguardLocked = false))
    assertFalse(isAppVisible(resumed = true, focused = false, interactive = true, keyguardLocked = false))
    assertFalse(isAppVisible(resumed = true, focused = true, interactive = false, keyguardLocked = false))
    assertFalse(isAppVisible(resumed = true, focused = true, interactive = true, keyguardLocked = true))
  }

  @Test fun homeBssidWinsOverStaleGeofence() {
    assertEquals(true, atHome("aa:bb:cc:dd:ee:ff", home, false, 10 * HOUR))
    assertEquals(true, atHome("aa:bb:cc:dd:ee:ff", home, false, 1 * HOUR)) // BSSID beats a fresh "outside" too
    assertEquals(true, atHome("AA:BB:CC:DD:EE:FF", home, null, 0L)) // case-insensitive
  }

  @Test fun staleGeofenceIsUnknown() {
    assertNull(atHome(null, home, true, 6 * HOUR))
    assertNull(atHome("11:22:33:44:55:66", home, true, 7 * HOUR))
    assertEquals(true, atHome(null, home, true, 6 * HOUR - 1))
    assertEquals(false, atHome("11:22:33:44:55:66", home, false, 1 * HOUR))
    assertNull(atHome(null, home, null, 0L))
    assertNull(atHome("aa:bb:cc:dd:ee:ff", null, null, 0L))
    // No home saved: a leftover geofence verdict means nothing.
    assertNull(atHome(null, null, true, 1L))
    // A geofence verdict from the future (clock change) isn't trusted.
    assertNull(atHome(null, home, true, -1L))
  }

  @Test fun bssidPlaceholderIsNull() {
    assertNull(cleanBssid(null))
    assertNull(cleanBssid("02:00:00:00:00:00"))
    assertNull(cleanBssid(""))
    assertEquals("aa:bb:cc:dd:ee:ff", cleanBssid("AA:BB:CC:DD:EE:FF"))
  }

  @Test fun systemValueMappings() {
    assertEquals(Ringer.NORMAL, ringerFrom(AudioManager.RINGER_MODE_NORMAL))
    assertEquals(Ringer.VIBRATE, ringerFrom(AudioManager.RINGER_MODE_VIBRATE))
    assertEquals(Ringer.SILENT, ringerFrom(AudioManager.RINGER_MODE_SILENT))
    assertEquals(Ringer.SILENT, ringerFrom(99)) // unknown → quietest
    assertFalse(isDnd(NotificationManager.INTERRUPTION_FILTER_ALL))
    assertTrue(isDnd(NotificationManager.INTERRUPTION_FILTER_PRIORITY))
    assertTrue(isDnd(NotificationManager.INTERRUPTION_FILTER_NONE))
    assertTrue(isDnd(NotificationManager.INTERRUPTION_FILTER_ALARMS))
    assertTrue(isDnd(NotificationManager.INTERRUPTION_FILTER_UNKNOWN))
    assertFalse(isInCall(AudioManager.MODE_NORMAL))
    assertTrue(isInCall(AudioManager.MODE_IN_CALL))
    assertTrue(isInCall(AudioManager.MODE_IN_COMMUNICATION))
    assertTrue(isInCall(AudioManager.MODE_RINGTONE))
    assertTrue(isInCall(AudioManager.MODE_CALL_SCREENING))
  }

  @Test fun otherRecordingIgnoresOurOwnSessions() {
    assertFalse(otherRecording(emptyList(), emptySet()))
    assertFalse(otherRecording(listOf(7), setOf(7)))
    assertTrue(otherRecording(listOf(7, 8), setOf(7)))
    assertTrue(otherRecording(listOf(3), emptySet()))
  }

  @Test fun failedReadFallsBackToTheQuietValue() {
    assertEquals(true, safeRead("dnd", quiet = true) { throw SecurityException("nope") })
    assertEquals(Ringer.SILENT, safeRead("ringer", quiet = Ringer.SILENT) { throw IllegalStateException() })
    assertEquals(false, safeRead("dnd", quiet = true) { false })
    assertNull(safeRead<String?>("bssid", quiet = null) { throw RuntimeException() })
    // The quiet fallbacks together never allow sound.
    val i = Inputs(
      now = java.time.LocalDateTime.of(2026, 12, 1, 14, 0), nowMs = 0L,
      dnd = true, inCall = false, otherRecording = false, ringer = Ringer.SILENT, mediaVolumeZero = true,
      faceDown = null, inPocket = null, route = Route.SPEAKER, atHome = null, appVisible = false,
      override = null, bold = false, sleep = SleepWindows.DEFAULT,
    )
    assertEquals(Level.SILENT, decide(i).level)
    assertEquals(Level.BUZZ, decide(i.copy(dnd = false, appVisible = true, atHome = true)).level)
  }

  @Test fun guessHeadphonesFromClass() {
    val av = BluetoothClass.Device.Major.AUDIO_VIDEO
    assertTrue(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_HEADPHONES))
    assertTrue(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_WEARABLE_HEADSET))
    assertTrue(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_HANDSFREE))
  }

  @Test fun carAndSpeakerAreNotHeadphones() {
    val av = BluetoothClass.Device.Major.AUDIO_VIDEO
    assertFalse(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO))
    assertFalse(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_LOUDSPEAKER))
    assertFalse(guessBtHeadphones(av, BluetoothClass.Device.AUDIO_VIDEO_UNCATEGORIZED))
    assertFalse(guessBtHeadphones(BluetoothClass.Device.Major.PHONE, BluetoothClass.Device.AUDIO_VIDEO_HEADPHONES))
  }

  @Test fun atHomeSourceMatchesAtHome() {
    val home = Home(1.0, 2.0, 100f, setOf("aa:bb"))
    assertEquals("none", atHomeSource("aa:bb", null, true, 0))
    assertEquals("bssid", atHomeSource("AA:BB", home, false, 0))
    assertEquals("geofence", atHomeSource("cc:dd", home, true, 1_000))
    assertEquals("geofence", atHomeSource(null, home, false, 1_000))
    assertEquals("none", atHomeSource(null, home, true, 7 * 3_600_000L)) // stale
    assertEquals("none", atHomeSource(null, home, null, 0))
  }
}
