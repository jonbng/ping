package expo.modules.walkieservice

import android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
import android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
import android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
import android.media.AudioDeviceInfo.TYPE_HDMI
import android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RouteObsTest {
  private val spk = OutDev(TYPE_BUILTIN_SPEAKER)
  private val wired = OutDev(TYPE_WIRED_HEADPHONES)
  private fun bt(kind: BtKind?, guess: Boolean = false, ok: Boolean = true) = OutDev(TYPE_BLUETOOTH_A2DP, "AA", kind, guess, ok)

  @Test fun categories() {
    assertEquals(OutCategory.BUILTIN, outCategory(TYPE_BUILTIN_SPEAKER))
    assertEquals(OutCategory.WIRED, outCategory(TYPE_WIRED_HEADPHONES))
    assertEquals(OutCategory.BT, outCategory(TYPE_BLUETOOTH_A2DP))
    assertEquals(OutCategory.OTHER, outCategory(TYPE_HDMI))
  }

  @Test fun observeOutputs() {
    assertEquals(RouteObs(Route.SPEAKER, OutCategory.BUILTIN, true), observeRoute(listOf(spk, OutDev(TYPE_BUILTIN_EARPIECE))))
    assertEquals(RouteObs(Route.WIRED, OutCategory.WIRED, true), observeRoute(listOf(spk, wired)))
    assertEquals(RouteObs(Route.BT_HEADPHONES, OutCategory.BT, true), observeRoute(listOf(bt(BtKind.HEADPHONES))))
    assertEquals(RouteObs(Route.BT_UNKNOWN, OutCategory.BT, false), observeRoute(listOf(bt(null, ok = false))))
    assertEquals(RouteObs(Route.BT_UNKNOWN, OutCategory.OTHER, true), observeRoute(listOf(OutDev(TYPE_HDMI))))
    // A failed read (no outputs at all) knows nothing.
    val none = observeRoute(emptyList())
    assertEquals(Route.BT_UNKNOWN, none.route)
    assertNull(none.category)
    assertFalse(none.kindKnown)
  }

  private fun obs(vararg d: OutDev) = observeRoute(d.toList())

  @Test fun sameRouteContinues() {
    assertFalse(routeObsStops(obs(spk), obs(spk)))
    assertFalse(routeObsStops(obs(bt(BtKind.HEADPHONES)), obs(bt(BtKind.HEADPHONES))))
  }

  @Test fun aTypeChangeAlwaysStops() {
    assertTrue(routeObsStops(obs(bt(BtKind.HEADPHONES)), obs(spk)))
    assertTrue(routeObsStops(obs(spk), obs(bt(BtKind.HEADPHONES))))
    assertTrue(routeObsStops(obs(wired), obs(spk)))
    assertTrue(routeObsStops(obs(wired), obs(bt(BtKind.HEADPHONES))))
    // Even when the new device's kind lookup failed.
    assertTrue(routeObsStops(obs(spk), obs(bt(null, ok = false))))
  }

  @Test fun aFailedKindLookupOnTheSameTypeDoesNotStop() {
    assertFalse(routeObsStops(obs(bt(BtKind.HEADPHONES)), obs(bt(null, ok = false))))
  }

  @Test fun aCleanKindChangeOnTheSameTypeStops() {
    assertTrue(routeObsStops(obs(bt(BtKind.HEADPHONES)), obs(bt(BtKind.SPEAKER))))
    assertTrue(routeObsStops(obs(bt(BtKind.HEADPHONES)), obs(bt(null, guess = true))))
  }

  @Test fun anUnknownDecidedRouteStopsOnlyOnACleanDifferentRead() {
    val unknown = observeRoute(emptyList()) // the gate's route read failed (LOUD only via Loud OK)
    assertTrue(routeObsStops(unknown, obs(spk)))
    assertFalse(routeObsStops(unknown, observeRoute(emptyList())))
    assertFalse(routeObsStops(obs(spk), observeRoute(emptyList()))) // a failed re-read is not a change
  }

  @Test fun emptyMessageIsHeldQuietly() {
    assertFalse(noAudioNotifies(framesReceived = 0))
    assertTrue(noAudioNotifies(framesReceived = 1))
  }
}
