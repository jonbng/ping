package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeTest {
  private class FakeVolume(var index: Int, override val max: Int = 15) : AudioVolume {
    val sets = mutableListOf<Int>()
    var failSet = false
    var failGet = false
    override fun get(): Int { if (failGet) throw SecurityException("get"); return index }
    override fun set(i: Int) { if (failSet) throw SecurityException("set"); sets += i; index = i }
  }

  private class FakeWatch : VolumeWatch {
    var onChange: (() -> Unit)? = null
    var starts = 0
    var stops = 0
    override fun start(onChange: () -> Unit) { starts++; this.onChange = onChange }
    override fun stop() { stops++; onChange = null }
    fun fire() = onChange?.invoke()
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
    val g = VolumeGuard(am, VolumeArbiter())
    g.apply(0.45f)
    assertEquals(7, am.index)
    g.restore()
    assertEquals(12, am.index)
  }

  @Test fun doesNotRestoreAfterUserChange() {
    val am = FakeVolume(12)
    val g = VolumeGuard(am, VolumeArbiter())
    g.apply(0.45f)
    am.index = 4 // user pressed volume-down during playback
    g.restore()
    assertEquals(4, am.index)
  }

  @Test fun neverLouderThanUser() {
    val am = FakeVolume(2)
    val g = VolumeGuard(am, VolumeArbiter())
    g.apply(0.45f)
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
    g.restore()
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun neverRaisesFromZero() {
    val am = FakeVolume(0)
    val g = VolumeGuard(am, VolumeArbiter())
    g.apply(0.45f)
    assertEquals(0, am.index)
    g.restore()
    assertEquals(0, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun restoreWithoutApplyDoesNothing() {
    val am = FakeVolume(9)
    VolumeGuard(am, VolumeArbiter()).restore()
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun restoreIsOneShot() {
    val am = FakeVolume(12)
    val g = VolumeGuard(am, VolumeArbiter())
    g.apply(0.45f)
    g.restore()
    am.index = 7 // user later picks the same index Talkie used
    g.restore()
    assertEquals(7, am.index)
  }

  // Overlapping playbacks share one session (knock at 0.2 -> 3/15, message at 0.45 -> 7/15).

  @Test fun knockThenMessageNeverRestoresMidPlayback() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val knock = s.acquire(am, VolumeLevels.KNOCK_SPEAKER)
    assertEquals(3, am.index)
    val msg = s.acquire(am, VolumeLevels.SPEAKER)
    assertEquals(3, am.index) // may only lower
    knock.release()
    assertTrue(am.index <= 7)
    assertEquals(3, am.index)
    msg.release()
    assertEquals(12, am.index)
    assertTrue(am.sets.all { it <= 7 || it == 12 })
    assertEquals(listOf(3, 12), am.sets)
  }

  @Test fun messageThenKnockRestoresUserLevel() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val msg = s.acquire(am, VolumeLevels.SPEAKER)
    assertEquals(7, am.index)
    val knock = s.acquire(am, VolumeLevels.KNOCK_SPEAKER)
    assertEquals(3, am.index)
    knock.release()
    assertEquals(3, am.index)
    msg.release()
    assertEquals(12, am.index)
  }

  @Test fun userChangeDuringOverlapIsKept() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val msg = s.acquire(am, VolumeLevels.SPEAKER)
    am.index = 10 // user presses volume-up mid-message
    val knock = s.acquire(am, VolumeLevels.KNOCK_SPEAKER)
    assertEquals(10, am.index) // Talkie stops touching it
    knock.release()
    msg.release()
    assertEquals(10, am.index)
  }

  @Test fun userChangeBeforeAnySetIsKept() {
    val am = FakeVolume(5)
    val s = VolumeArbiter()
    val msg = s.acquire(am, VolumeLevels.SPEAKER) // 7 > 5: nothing set
    am.index = 9
    val knock = s.acquire(am, VolumeLevels.KNOCK_SPEAKER)
    knock.release()
    msg.release()
    assertEquals(9, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun doubleApplyOnSameLeaseIsIgnored() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val g = VolumeGuard(am, s)
    g.apply(VolumeLevels.SPEAKER)
    g.apply(VolumeLevels.KNOCK_SPEAKER)
    assertEquals(7, am.index)
    g.restore()
    assertEquals(12, am.index)
    // Releasing a lease twice doesn't end someone else's session.
    val a = s.acquire(am, VolumeLevels.SPEAKER)
    val b = s.acquire(am, VolumeLevels.SPEAKER)
    a.release()
    a.release()
    assertEquals(7, am.index)
    b.release()
    assertEquals(12, am.index)
  }

  @Test fun newSessionCapturesFreshUserIndex() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    s.acquire(am, VolumeLevels.SPEAKER).release()
    am.index = 9
    val l = s.acquire(am, VolumeLevels.SPEAKER)
    l.release()
    assertEquals(9, am.index)
  }

  @Test fun heardMsFromHeadPosition() {
    assertEquals(0L, heardMs(0, 16_000))
    assertEquals(150L, heardMs(2_400, 16_000))
    assertEquals(300L, heardMs(4_800, 16_000))
    // playbackHeadPosition is an unsigned 32-bit counter.
    assertEquals(0xFFFFFFFFL * 1000 / 16_000, heardMs(-1, 16_000))
  }

  @Test fun failedSetGivesNotOk() {
    val am = FakeVolume(12).apply { failSet = true }
    val l = VolumeArbiter().acquire(am, VolumeLevels.SPEAKER)
    assertFalse(l.ok)
    l.release()
    assertEquals(12, am.index)
    val g = FakeVolume(12).apply { failGet = true }
    assertFalse(VolumeArbiter().acquire(g, VolumeLevels.SPEAKER).ok)
  }

  @Test fun okWhenNoLoweringNeededOrAtZero() {
    assertTrue(VolumeArbiter().acquire(FakeVolume(2), VolumeLevels.SPEAKER).ok)
    assertTrue(VolumeArbiter().acquire(FakeVolume(0), VolumeLevels.SPEAKER).ok)
    assertTrue(VolumeArbiter().acquire(FakeVolume(12), VolumeLevels.SPEAKER).ok)
  }

  @Test fun knockSkipsWhenNotOk() {
    val am = FakeVolume(12).apply { failSet = true }
    val s = VolumeArbiter()
    var played = false
    assertFalse(playIfVolumeOk({ s.acquire(am, VolumeLevels.KNOCK_SPEAKER) }) { played = true })
    assertFalse(played)
    // The lease was released: a fresh session starts cleanly.
    am.failSet = false
    assertTrue(playIfVolumeOk({ s.acquire(am, VolumeLevels.KNOCK_SPEAKER) }) { played = true; assertEquals(3, am.index) })
    assertTrue(played)
    assertEquals(12, am.index)
  }

  @Test fun userDownThenBackUpIsDetected() {
    val am = FakeVolume(12)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val l = s.acquire(am, VolumeLevels.SPEAKER)
    assertEquals(7, am.index)
    w.fire() // Talkie's own set: must not latch
    am.index = 6; w.fire()
    am.index = 7; w.fire()
    l.release()
    assertEquals(7, am.index)
    assertEquals(1, w.starts)
    assertEquals(1, w.stops)
  }

  @Test fun ownSetDoesNotLatch() {
    val am = FakeVolume(12)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val l = s.acquire(am, VolumeLevels.SPEAKER)
    w.fire()
    l.release()
    assertEquals(12, am.index)
  }

  @Test fun watchStartsOncePerSession() {
    val am = FakeVolume(12)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val a = s.acquire(am, VolumeLevels.SPEAKER)
    val b = s.acquire(am, VolumeLevels.KNOCK_SPEAKER)
    a.release()
    assertEquals(0, w.stops)
    b.release()
    assertEquals(1, w.starts)
    assertEquals(1, w.stops)
  }

  @Test fun persistsWhileLoweredAndClearsOnRestore() {
    val kv = InMemoryKeyValueStore()
    val store = VolumeStore(kv)
    val am = FakeVolume(12)
    val l = VolumeArbiter(store = store).acquire(am, VolumeLevels.SPEAKER)
    assertEquals(VolumeStore.Saved(12, 7), store.load())
    l.release()
    assertEquals(null, store.load())
    assertEquals(emptySet<String>(), kv.keys())
  }

  @Test fun reconcileRestoresOnlyIfUntouched() {
    val store = VolumeStore(InMemoryKeyValueStore())
    // Process died while Talkie held 7: restore 12.
    store.save(12, 7)
    val untouched = FakeVolume(7)
    reconcileVolume(store, untouched)
    assertEquals(12, untouched.index)
    assertEquals(null, store.load())
    // The user changed it since: keep theirs, still clear.
    store.save(12, 7)
    val changed = FakeVolume(5)
    reconcileVolume(store, changed)
    assertEquals(5, changed.index)
    assertEquals(null, store.load())
    // Nothing saved: nothing happens.
    val none = FakeVolume(7)
    reconcileVolume(store, none)
    assertEquals(emptyList<Int>(), none.sets)
  }

  @Test fun eachSessionResetsUserIndex() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val a = s.acquire(am, VolumeLevels.SPEAKER)
    am.index = 4 // user change latches this session
    a.release()
    assertEquals(4, am.index)
    am.index = 10
    val b = s.acquire(am, VolumeLevels.SPEAKER)
    assertEquals(7, am.index) // fresh session: not latched, new user index
    b.release()
    assertEquals(10, am.index)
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
