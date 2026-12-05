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
    am.index = 7 // user later picks the same index Ping used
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
    assertEquals(10, am.index) // Ping stops touching it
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
    w.fire() // Ping's own set: must not latch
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
    // Process died while Ping held 7: restore 12.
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

  // A fraction of 1 with no floor leaves the volume alone. The speaker floor is a separate request.

  @Test fun observeLeaveVolumeUntouched() {
    val am = FakeVolume(3)
    val l = VolumeArbiter().acquire(am, 1f)
    assertTrue(l.ok)
    l.release()
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun observeDuringLoweredSessionKeepsItLowered() {
    val am = FakeVolume(12)
    val s = VolumeArbiter()
    val inEar = s.acquire(am, MSG) // lowered to 7
    val out = s.acquire(am, 1f)
    assertEquals(7, am.index)
    inEar.release(); out.release()
    assertEquals(12, am.index)
  }

  @Test fun loudnessGainsAndSpeakerFloor() {
    assertEquals(0f, Loudness.QUIET.makeupDb, 0f)
    assertFalse(Loudness.QUIET.loudener().active)
    assertEquals(0f, Loudness.QUIET.speakerFloor, 0f)
    assertEquals(10f, Loudness.NORMAL.makeupDb, 0f)
    assertEquals(16f, Loudness.LOUD.makeupDb, 0f)
    assertEquals(22f, Loudness.MAX.makeupDb, 0f)
    assertEquals(VolumeLevels.SPEAKER_MIN, Loudness.LOUD.speakerFloor, 0f)
    assertEquals(Loudness.NORMAL.speakerFloor, Loudness.MAX.speakerFloor, 0f)
    val gains = Loudness.values().map { it.makeupDb }
    assertEquals(gains.sorted(), gains)
  }

  // Speaker floor: half of max (8 of 15). Mute stays mute. A cap never raises. A later acquire never raises.

  @Test fun raisesLowSpeakerVolumeToTheFloorAndRestores() {
    val store = VolumeStore(InMemoryKeyValueStore())
    val am = FakeVolume(2)
    val l = VolumeArbiter(store = store).acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    assertTrue(l.ok)
    assertEquals(8, am.index)
    assertEquals(VolumeStore.Saved(2, 8), store.load())
    l.release()
    assertEquals(2, am.index)
    assertEquals(null, store.load())
  }

  @Test fun leavesSpeakerVolumeAtOrAboveTheFloor() {
    val at = FakeVolume(8)
    VolumeArbiter().acquire(at, 1f, VolumeLevels.SPEAKER_MIN).release()
    assertEquals(emptyList<Int>(), at.sets)
    val above = FakeVolume(12)
    VolumeArbiter().acquire(above, 1f, VolumeLevels.SPEAKER_MIN).release()
    assertEquals(emptyList<Int>(), above.sets)
  }

  @Test fun doesNotRaiseMutedSpeaker() {
    val am = FakeVolume(0)
    val l = VolumeArbiter().acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    assertTrue(l.ok)
    l.release()
    assertEquals(0, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun floorDoesNotApplyToACap() {
    val am = FakeVolume(2)
    val l = VolumeArbiter().acquire(am, MSG, VolumeLevels.SPEAKER_MIN)
    assertTrue(l.ok)
    l.release()
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
  }

  @Test fun userChangeDuringARaisedPlaybackIsKept() {
    val am = FakeVolume(2)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val l = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    w.fire() // Ping's own raise
    am.index = 3
    w.fire()
    l.release()
    assertEquals(3, am.index)
  }

  @Test fun ownRaiseDoesNotLatch() {
    val am = FakeVolume(2)
    val w = FakeWatch()
    val s = VolumeArbiter(w)
    val l = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    w.fire()
    l.release()
    assertEquals(2, am.index)
  }

  @Test fun failedRaiseGivesNotOk() {
    val am = FakeVolume(2).apply { failSet = true }
    val l = VolumeArbiter().acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    assertFalse(l.ok)
    l.release()
    assertEquals(2, am.index)
  }

  @Test fun overlappingSpeakerFloorsStayUpUntilBothRelease() {
    val am = FakeVolume(2)
    val s = VolumeArbiter()
    val knock = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    val msg = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    assertEquals(8, am.index)
    knock.release()
    assertEquals(8, am.index)
    msg.release()
    assertEquals(2, am.index)
    assertEquals(listOf(8, 2), am.sets)
  }

  @Test fun laterObserveKeepsARaisedFloor() {
    val am = FakeVolume(2)
    val s = VolumeArbiter()
    val speaker = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    val watch = s.acquire(am, 1f)
    assertEquals(8, am.index)
    watch.release()
    speaker.release()
    assertEquals(2, am.index)
  }

  @Test fun floorDoesNotRaiseMidSession() {
    val am = FakeVolume(2)
    val s = VolumeArbiter()
    val first = s.acquire(am, 1f)
    val second = s.acquire(am, 1f, VolumeLevels.SPEAKER_MIN)
    assertEquals(2, am.index)
    assertEquals(emptyList<Int>(), am.sets)
    second.release()
    first.release()
    assertEquals(2, am.index)
  }

  @Test fun inEarGainCapsWithoutTouchingVolume() {
    assertEquals(1f, inEarGain(userIndex = 4, capIndex = 5, userDb = -30f, capDb = -25f)!!, 0f)
    assertEquals(0.5f, inEarGain(userIndex = 15, capIndex = 5, userDb = 0f, capDb = -6.0206f)!!, 1e-3f)
  }

  @Test fun inEarGainUnknownWhenCurveIsFlat() {
    // Bluetooth absolute volume: every index reads 0 dB, so the stream has to be lowered instead.
    assertEquals(null, inEarGain(userIndex = 15, capIndex = 5, userDb = 0f, capDb = 0f))
    assertEquals(null, inEarGain(userIndex = 15, capIndex = 5, userDb = Float.NaN, capDb = -20f))
    assertEquals(null, inEarGain(userIndex = 15, capIndex = 5, userDb = 0f, capDb = Float.NEGATIVE_INFINITY))
  }
}
