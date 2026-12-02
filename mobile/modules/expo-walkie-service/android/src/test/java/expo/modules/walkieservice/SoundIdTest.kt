package expo.modules.walkieservice

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class SoundIdTest {
  private val sr = 16_000
  private val all = SOUND_VOICES.flatMap { v -> SOUND_MOTIFS.flatMap { m -> SOUND_PITCHES.map { p -> SoundRecipe(v, m, p) } } }

  @Test fun thereAre144() = assertEquals(144, all.size)

  @Test fun everyRecipePeaksAtCap() {
    for (r in all) {
      val peak = renderSoundId(r).maxOf { abs(it.toInt()) }
      assertTrue("$r peak $peak", abs(peak - SOUND_ID_PEAK) <= 1)
    }
  }

  @Test fun everyRecipeUnderOneSecond() {
    for (r in all) assertTrue("$r", renderSoundId(r).size in 1..sr * 900 / 1000)
  }

  @Test fun deterministic() {
    for (r in all) assertArrayEquals("$r", renderSoundId(r), renderSoundId(r))
  }

  @Test fun startsAndEndsAtSilence() {
    for (r in all) {
      val pcm = renderSoundId(r)
      assertTrue("$r first", abs(pcm.first().toInt()) <= 1)
      assertTrue("$r last", abs(pcm.last().toInt()) <= 1)
    }
  }

  /** Each note fades in and out on its own, so overlapping notes never click on or off. */
  @Test fun notesStartAndEndQuietly() {
    for (v in SOUND_VOICES) for (p in SOUND_PITCHES) for (step in 0..4) {
      val pcm = renderNote(v, noteHz(step, p), sr / 4, sr)
      val peak = pcm.maxOf { abs(it) }
      assertTrue("$v $p $step", peak > 0f)
      assertTrue("$v $p $step onset", abs(pcm[0]) <= 0.01f * peak)
      assertTrue("$v $p $step end", abs(pcm.last()) <= 0.01f * peak)
      // The first 1 ms stays well under the note's peak: an attack, not a step.
      assertTrue("$v $p $step attack", (0 until sr / 1000).maxOf { abs(pcm[it]) } <= 0.5f * peak)
    }
  }

  @Test fun pitchShiftsOctave() {
    // The whistle is a near-pure sine: count zero crossings over the first note of "up".
    fun hz(p: String): Double {
      val pcm = renderSoundId(SoundRecipe("whistle", "up", p))
      val from = sr * 50 / 1000
      val until = sr * 150 / 1000
      var crossings = 0
      for (i in from + 1 until until) if ((pcm[i - 1] < 0) != (pcm[i] < 0)) crossings++
      return crossings / 2.0 / ((until - from).toDouble() / sr)
    }
    val mid = hz("mid")
    assertEquals(523.0, mid, 15.0)
    assertEquals(0.5, hz("low") / mid, 0.03)
    assertEquals(2.0, hz("high") / mid, 0.06)
  }

  @Test fun motifsEndBy900ms() {
    for ((m, notes) in MOTIF_NOTES) assertTrue(m, notes.maxOf { it.startMs + it.lengthMs } <= 900)
    assertEquals(SOUND_MOTIFS.toSet(), MOTIF_NOTES.keys)
  }

  @Test fun parseTable() {
    assertEquals(SoundRecipe("bell", "up", "low"), parseSoundRecipe("""{"v":1,"voice":"bell","motif":"up","pitch":"low"}"""))
    assertEquals(SoundRecipe("bell", "up", "low"), parseSoundRecipe("""{"pitch":"low","extra":true,"motif":"up","voice":"bell","v":1}"""))
    for (bad in listOf(
      null, "", "  ", "nope", "[]", "{}",
      """{"v":2,"voice":"bell","motif":"up","pitch":"low"}""",
      """{"v":"1","voice":"bell","motif":"up","pitch":"low"}""",
      """{"v":1,"voice":"kazoo","motif":"up","pitch":"low"}""",
      """{"v":1,"voice":"bell","motif":"sideways","pitch":"low"}""",
      """{"v":1,"voice":"bell","motif":"up","pitch":"medium"}""",
      """{"v":1,"voice":"bell","motif":"up"}""",
    )) assertNull(bad, parseSoundRecipe(bad))
  }

  @Test fun jsonRoundTrips() {
    for (r in all) assertEquals(r, parseSoundRecipe(soundRecipeJson(r)))
  }

  @Test fun catalogMatchesFixture() {
    val text = javaClass.classLoader!!.getResource("sound-catalog.json")!!.readText()
    val o = JSONObject(text)
    fun list(k: String) = o.getJSONArray(k).let { a -> (0 until a.length()).map { a.getString(it) } }
    assertEquals(list("voices"), SOUND_VOICES)
    assertEquals(list("motifs"), SOUND_MOTIFS)
    assertEquals(list("pitches"), SOUND_PITCHES)
  }
}
