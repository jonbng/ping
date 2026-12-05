package expo.modules.walkieservice

import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * Not a check: writes sound IDs as WAV files for tuning by ear on a computer. Skipped unless the environment
 * variable SOUND_ID_PREVIEW_DIR is set. One file per voice (every motif at mid, then each pitch for "updown",
 * with 400 ms gaps) and one file per recipe:
 *   SOUND_ID_PREVIEW_DIR=/tmp/sounds ./gradlew :expo-walkie-service:testDebugUnitTest --tests '*SoundIdPreview*'
 */
class SoundIdPreview {
  @Test fun writePreviews() {
    val dir = System.getenv("SOUND_ID_PREVIEW_DIR")
    assumeTrue(!dir.isNullOrBlank())
    val out = File(dir!!).apply { mkdirs() }
    val sr = 16_000
    val gap = ShortArray(sr * 400 / 1000)
    for (v in SOUND_VOICES) {
      val parts = SOUND_MOTIFS.map { renderSoundId(SoundRecipe(v, it, "mid")) } +
        SOUND_PITCHES.map { renderSoundId(SoundRecipe(v, "updown", it)) }
      val all = parts.flatMap { it.toList() + gap.toList() }.toShortArray()
      File(out, "voice-$v.wav").writeBytes(pcm16Wav(all, sr))
      for (m in SOUND_MOTIFS) for (p in SOUND_PITCHES)
        File(out, "$v-$m-$p.wav").writeBytes(pcm16Wav(renderSoundId(SoundRecipe(v, m, p)), sr))
    }
  }
}
