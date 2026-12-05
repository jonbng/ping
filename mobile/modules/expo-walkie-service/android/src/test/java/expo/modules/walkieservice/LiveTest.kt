package expo.modules.walkieservice

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveTest {
  @Test fun latchStateTracksMineAndOnMe() {
    val s = LatchState()
    assertFalse(s.inStretch())
    assertTrue(s.apply("me", "mia", "me", true))
    assertEquals("mia", s.partner())
    assertTrue(s.apply("me", "me", "theo", true))
    assertEquals("theo", s.partner()) // my own latch wins
    assertFalse(s.apply("me", "sam", "theo", true)) // not about me
    assertTrue(s.apply("me", "me", "theo", false))
    assertEquals("mia", s.partner())
    assertTrue(s.apply("me", "mia", "me", false))
    assertFalse(s.inStretch())
    assertNull(s.partner())
  }

  @Test fun unlatchingSomeoneElseDoesNothing() {
    val s = LatchState()
    s.apply("me", "me", "mia", true)
    assertFalse(s.apply("me", "me", "theo", false))
    assertEquals("mia", s.mine)
  }

  @Test fun clearForgetsEverything() {
    val s = LatchState()
    s.apply("me", "me", "mia", true)
    s.apply("me", "sam", "me", true)
    s.clear()
    assertFalse(s.inStretch())
  }

  @Test fun headsetsBeatBluetoothBeatTheSpeaker() {
    val sp = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    val ear = AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
    val bt = AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    val wired = AudioDeviceInfo.TYPE_WIRED_HEADSET
    assertEquals(sp, LiveAudio.pickDevice(listOf(ear, sp)))
    assertEquals(bt, LiveAudio.pickDevice(listOf(ear, sp, bt)))
    assertEquals(wired, LiveAudio.pickDevice(listOf(sp, bt, wired)))
    assertNull(LiveAudio.pickDevice(listOf(ear)))
  }
}
