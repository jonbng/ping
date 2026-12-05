package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Test

class VolumeTest {
  private class FakeVolume(var index: Int, override val max: Int = 15) : AudioVolume {
    val sets = mutableListOf<Int>()
    override fun get() = index
    override fun set(i: Int) { sets += i; index = i }
  }

  @Test fun targetIndexRoundsAndFloorsAtOne() {
    assertEquals(7, targetIndex(0.45f, 15)) // 6.75 -> 7
    assertEquals(5, targetIndex(0.35f, 15)) // 5.25 -> 5
    assertEquals(3, targetIndex(0.2f, 15))
    assertEquals(1, targetIndex(0.01f, 15))
    assertEquals(1, targetIndex(0f, 15))
    assertEquals(15, targetIndex(1f, 15))
    assertEquals(15, targetIndex(2f, 15))
  }

  @Test fun restoresPreviousVolume() {
    val am = FakeVolume(12)
    val g = VolumeGuard(am)
    g.apply(0.45f)
    assertEquals(7, am.index)
    g.restore()
    assertEquals(12, am.index)
  }

  @Test fun doesNotRestoreAfterUserChange() {
    val am = FakeVolume(12)
    val g = VolumeGuard(am)
    g.apply(0.45f)
    am.index = 4 // user pressed volume-down during playback
    g.restore()
    assertEquals(4, am.index)
  }

  @Test fun neverLouderThanUser() {
    val am = FakeVolume(2)
    val g = VolumeGuard(am)
    g.apply(0.45f)
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
    g.restore()
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun neverRaisesFromZero() {
    val am = FakeVolume(0)
    val g = VolumeGuard(am)
    g.apply(0.45f)
    assertEquals(0, am.index)
    g.restore()
    assertEquals(0, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun restoreWithoutApplyDoesNothing() {
    val am = FakeVolume(9)
    VolumeGuard(am).restore()
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun restoreIsOneShot() {
    val am = FakeVolume(12)
    val g = VolumeGuard(am)
    g.apply(0.45f)
    g.restore()
    am.index = 7 // user later picks the same index Talkie used
    g.restore()
    assertEquals(7, am.index)
  }

  @Test fun fadeGainRampsOver300ms() {
    assertEquals(0f, fadeGain(0), 1e-6f)
    assertEquals(0.5f, fadeGain(150), 1e-6f)
    assertEquals(1f, fadeGain(300), 1e-6f)
    assertEquals(1f, fadeGain(900), 1e-6f)
    assertEquals(0f, fadeGain(-5), 1e-6f)
    assertEquals(1f, fadeGain(0, fadeMs = 0), 1e-6f)
  }
}
