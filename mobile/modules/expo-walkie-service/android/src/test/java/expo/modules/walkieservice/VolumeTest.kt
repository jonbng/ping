package expo.modules.walkieservice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeTest {
  // Fixed fractions so these tests exercise the arbiter, not the levels tuned by ear in VolumeLevels.
  private val MSG = 0.45f
  private val KNOCK = 0.2f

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
    val knock = s.acquire(am, KNOCK)
    assertEquals(3, am.index)
    val msg = s.acquire(am, MSG)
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
    val msg = s.acquire(am, MSG)
    assertEquals(7, am.index)
    val knock = s.acquire(am, KNOCK)
    assertEquals(3, am.index)
    knock.release()
    assertEquals(3, am.index)
    msg.release()
    assertEquals(12, am.index)
  }

  @Test fun userChangeDuringOverlapIsKept() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val msg = s.acquire(am, MSG)
    am.index = 10 // user presses volume-up mid-message
    val knock = s.acquire(am, KNOCK)
    assertEquals(10, am.index) // Talkie stops touching it
    knock.release()
    msg.release()
    assertEquals(10, am.index)
  }

  @Test fun userChangeBeforeAnySetIsKept() {
    val am = FakeVolume(5)
    val s = VolumeArbiter()
    val msg = s.acquire(am, MSG) // 7 > 5: nothing set
    am.index = 9
    val knock = s.acquire(am, KNOCK)
    knock.release()
    msg.release()
    assertEquals(9, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun doubleApplyOnSameLeaseIsIgnored() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val g = VolumeGuard(am, s)
    g.apply(MSG)
    g.apply(KNOCK)
    assertEquals(7, am.index)
    g.restore()
    assertEquals(12, am.index)
    // Releasing a lease twice doesn't end someone else's session.
    val a = s.acquire(am, MSG)
    val b = s.acquire(am, MSG)
    a.release()
    a.release()
    assertEquals(7, am.index)
    b.release()
    assertEquals(12, am.index)
  }

  @Test fun newSessionCapturesFreshUserIndex() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    s.acquire(am, MSG).release()
    am.index = 9
    val l = s.acquire(am, MSG)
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
    val l = VolumeArbiter().acquire(am, MSG)
    assertFalse(l.ok)
    l.release()
    assertEquals(12, am.index)
    val g = FakeVolume(12).apply { failGet = true }
    assertFalse(VolumeArbiter().acquire(g, MSG).ok)
  }

  @Test fun okWhenNoLoweringNeededOrAtZero() {
    assertTrue(VolumeArbiter().acquire(FakeVolume(2), MSG).ok)
    assertTrue(VolumeArbiter().acquire(FakeVolume(0), MSG).ok)
    assertTrue(VolumeArbiter().acquire(FakeVolume(12), MSG).ok)
  }

  @Test fun knockSkipsWhenNotOk() {
    val am = FakeVolume(12).apply { failSet = true }
    val s = VolumeArbiter()
    var played = false
    assertFalse(playIfVolumeOk({ s.acquire(am, KNOCK) }) { played = true })
    assertFalse(played)
    // The lease was released: a fresh session starts cleanly.
    am.failSet = false
    assertTrue(playIfVolumeOk({ s.acquire(am, KNOCK) }) { played = true; assertEquals(3, am.index) })
    assertTrue(played)
    assertEquals(12, am.index)
  }

  @Test fun userDownThenBackUpIsDetected() {
    val am = FakeVolume(12)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val l = s.acquire(am, MSG)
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
    val l = s.acquire(am, MSG)
    w.fire()
    l.release()
    assertEquals(12, am.index)
  }

  @Test fun watchStartsOncePerSession() {
    val am = FakeVolume(12)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val a = s.acquire(am, MSG)
    val b = s.acquire(am, KNOCK)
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
    val l = VolumeArbiter(store = store).acquire(am, MSG)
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
    val a = s.acquire(am, MSG)
    am.index = 4 // user change latches this session
    a.release()
    assertEquals(4, am.index)
    am.index = 10
    val b = s.acquire(am, MSG)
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

  // Loudspeaker playback may raise a low media volume, and puts it back afterwards.

  @Test fun raiseLiftsLowVolumeAndRestores() {
    val am = FakeVolume(3)
    val l = VolumeArbiter().acquire(am, 0.8f, raise = true)
    assertTrue(l.ok)
    assertEquals(12, am.index)
    l.release()
    assertEquals(3, am.index)
  }

  @Test fun raiseNeverLiftsMutedVolume() {
    val am = FakeVolume(0)
    val l = VolumeArbiter().acquire(am, 0.8f, raise = true)
    assertTrue(l.ok)
    assertEquals(0, am.index)
    l.release()
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun withoutRaiseStaysAtOrBelowUser() {
    val am = FakeVolume(3)
    VolumeArbiter().acquire(am, 0.8f).release()
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun laterAcquireInSessionNeverRaises() {
    val am = FakeVolume(3)
    val s = VolumeArbiter()
    val knock = s.acquire(am, 0.4f, raise = true)
    assertEquals(6, am.index)
    val msg = s.acquire(am, 0.8f, raise = true)
    assertEquals(6, am.index) // no jump mid-knock
    knock.release(); msg.release()
    assertEquals(3, am.index)
  }

  @Test fun raisedSessionIsRecoveredAfterProcessDeath() {
    val store = VolumeStore(InMemoryKeyValueStore())
    val am = FakeVolume(3)
    VolumeArbiter(store = store).acquire(am, 0.8f, raise = true) // never released: process dies
    assertEquals(VolumeStore.Saved(3, 12), store.load())
    reconcileVolume(store, am)
    assertEquals(3, am.index)
  }
}
