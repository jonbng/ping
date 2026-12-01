package expo.modules.walkieservice

import android.content.ComponentName
import android.content.Context
import android.graphics.drawable.Icon
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

// The quick-settings tile for the manual override (spec §6.6): Auto → Loud OK 1 h → Quiet 1 h → Auto.

const val TILE_OVERRIDE_MS = 60 * 60 * 1000L

/** The override in force for display: a timed one that has run out is Auto (null). */
fun shownOverride(o: Override?, nowMs: Long): Override? = when (o) {
  is Override.LoudOk -> o.takeIf { nowMs < it.untilMs }
  is Override.Quiet -> o.takeIf { nowMs < it.untilMs }
  else -> o
}

/** One tap: Auto → Loud OK 1 h → Quiet 1 h → Auto. "Quiet until home" (set from the app) goes back to Auto. */
fun nextTileOverride(current: Override?, nowMs: Long): Override? = when (shownOverride(current, nowMs)) {
  null -> Override.LoudOk(nowMs + TILE_OVERRIDE_MS)
  is Override.LoudOk -> Override.Quiet(nowMs + TILE_OVERRIDE_MS)
  is Override.Quiet, Override.QuietUntilHome -> null
}

/** Whole minutes left, rounded up (so "1 min" until it actually ends). */
fun minutesLeft(untilMs: Long, nowMs: Long): Long = maxOf(0L, (untilMs - nowMs + 59_999) / 60_000)

private fun remaining(min: Long) = if (min >= 60) "${min / 60} h ${(min % 60).toString().padStart(2, '0')} min left" else "$min min left"

/** The tile's label and subtitle. */
fun tileText(o: Override?, nowMs: Long): Pair<String, String> = when (val s = shownOverride(o, nowMs)) {
  null -> "Talkie: Auto" to "Decides when to play"
  is Override.LoudOk -> "Talkie: Loud OK" to remaining(minutesLeft(s.untilMs, nowMs))
  is Override.Quiet -> "Talkie: Quiet" to remaining(minutesLeft(s.untilMs, nowMs))
  Override.QuietUntilHome -> "Talkie: Quiet" to "Until you're home"
}

class OverrideTile : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    refresh()
  }

  override fun onClick() {
    super.onClick()
    val next = nextTileOverride(Prefs.of(this).override, System.currentTimeMillis())
    // Making it louder needs the phone unlocked; Quiet and Auto may be set from the lock screen.
    if (next is Override.LoudOk && isLocked) unlockAndRun { apply() } else apply()
  }

  /** Recomputes from the current state (time may have passed while unlocking) and stores it. */
  private fun apply() {
    val prefs = Prefs.of(this)
    val next = nextTileOverride(prefs.override, System.currentTimeMillis())
    prefs.override = next
    WalkieLog.i("override", "tile → ${next?.let(::overrideKind) ?: "auto"}")
    refresh()
  }

  private fun refresh() {
    val tile = qsTile ?: return
    val o = shownOverride(Prefs.of(this).override, System.currentTimeMillis())
    val (label, sub) = tileText(o, System.currentTimeMillis())
    tile.state = if (o == null) Tile.STATE_INACTIVE else Tile.STATE_ACTIVE
    tile.icon = Icon.createWithResource(this, android.R.drawable.ic_lock_silent_mode_off)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      tile.label = label
      tile.subtitle = sub
    } else {
      tile.label = if (o == null) label else "$label · $sub"
    }
    tile.updateTile()
  }

  companion object {
    /** Asks the system to refresh the tile (after the app changed the override). Never throws. */
    fun requestUpdate(ctx: Context) {
      try {
        requestListeningState(ctx.applicationContext, ComponentName(ctx.applicationContext, OverrideTile::class.java))
      } catch (e: Exception) {
        WalkieLog.i("override", "tile refresh failed: ${e.message}")
      }
    }
  }
}
