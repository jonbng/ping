package expo.modules.walkieservice

import java.util.concurrent.ConcurrentHashMap

/** Audio session ids of Talkie's own active recordings, so InputsReader can tell "another app is recording"
 *  apart from us (activeRecordingConfigurations hides other apps' uids). */
object OwnRecording {
  private val ids = ConcurrentHashMap.newKeySet<Int>()
  fun add(sessionId: Int) { ids.add(sessionId) }
  fun remove(sessionId: Int) { ids.remove(sessionId) }
  fun snapshot(): Set<Int> = ids.toSet()
}
