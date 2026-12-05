package expo.modules.walkieservice

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Latches as the relay reports them (live talk spec §5.3): who I'm latched to, and who is latched to me.
 * While either is set, a live stretch is open, and cold messages from anyone else are held (spec §5.5).
 */
class LatchState {
  var mine: String? = null
    private set
  private val onMe = linkedSetOf<String>()

  /** Applies a relay latch control. Returns true if it changed anything. */
  @Synchronized fun apply(me: String, by: String, with: String, on: Boolean): Boolean {
    return when {
      by == me && on -> (mine != with).also { mine = with }
      by == me -> (mine == with).also { if (it) mine = null }
      with == me && on -> onMe.add(by)
      with == me -> onMe.remove(by)
      else -> false
    }
  }

  @Synchronized fun clear() {
    mine = null
    onMe.clear()
  }

  @Synchronized fun inStretch(): Boolean = mine != null || onMe.isNotEmpty()

  /** The person a stretch is with: who I'm latched to, else the first one latched to me. */
  @Synchronized fun partner(): String? = mine ?: onMe.firstOrNull()
}

object LiveLatch {
  val state = LatchState()
}

/**
 * Call-audio mode for live talk (spec §7.1): communication mode, so the platform echo canceller runs, with the
 * speaker (or a headset) chosen explicitly, since communication mode defaults to the earpiece. Reference
 * counted: entered by each live rx and live tx, left when the last one ends. Main thread only.
 */
object LiveAudio {
  @Volatile var active = false
    private set
  private var users = 0
  private var am: AudioManager? = null
  private var savedMode = AudioManager.MODE_NORMAL
  private val main = Handler(Looper.getMainLooper())
  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = route()
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = route()
  }

  fun enter(ctx: Context) {
    if (users++ > 0) return
    val m = ctx.getSystemService(AudioManager::class.java) ?: return
    am = m
    try {
      savedMode = m.mode
      m.mode = AudioManager.MODE_IN_COMMUNICATION
      active = true
      route()
      m.registerAudioDeviceCallback(devices, main)
      WalkieLog.i("live", "call audio on")
    } catch (e: Exception) {
      WalkieLog.i("live", "call audio failed: ${e.message}")
    }
  }

  fun exit() {
    if (users == 0) return
    if (--users > 0) return
    val m = am ?: return
    try {
      m.unregisterAudioDeviceCallback(devices)
      if (Build.VERSION.SDK_INT >= 31) m.clearCommunicationDevice()
      else @Suppress("DEPRECATION") { m.isSpeakerphoneOn = false }
      m.mode = if (savedMode == AudioManager.MODE_IN_COMMUNICATION) AudioManager.MODE_NORMAL else savedMode
    } catch (e: Exception) {
      WalkieLog.i("live", "call audio restore failed: ${e.message}")
    }
    active = false
    WalkieLog.i("live", "call audio off")
  }

  /** Wired/USB headset first, then a Bluetooth headset (call profile), else the speaker (spec §5.6). */
  private fun route() {
    val m = am ?: return
    try {
      if (Build.VERSION.SDK_INT >= 31) {
        val all = m.availableCommunicationDevices
        val pick = pickDevice(all.map { it.type })?.let { t -> all.first { it.type == t } }
        if (pick != null) m.setCommunicationDevice(pick)
      } else {
        val outs = m.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
        @Suppress("DEPRECATION")
        m.isSpeakerphoneOn = pickDevice(outs) == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
      }
    } catch (e: Exception) {
      WalkieLog.i("live", "route failed: ${e.message}")
    }
  }

  internal fun pickDevice(types: List<Int>): Int? = PREFERENCE.firstOrNull { it in types }

  private val PREFERENCE = listOf(
    AudioDeviceInfo.TYPE_WIRED_HEADSET,
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
    AudioDeviceInfo.TYPE_USB_HEADSET,
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
  )

  /** Playback attributes for live talk: the voice-call stream (spec §5.6, §7.1). */
  fun attributes(): AudioAttributes = AudioAttributes.Builder()
    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()
}

/**
 * The one /ctl socket per device (live talk plan): open while warm mode is on or the app is visible. It tells
 * the relay whether we're here, pings so a dead network is noticed, and carries latches and live "incoming"s.
 * The relay keeps only the newest socket per device, so warm mode and presence must share this one.
 */
object ControlLink {
  private var appCtx: Context? = null
  private var cfg: WalkieConfig? = null
  private var warm = false
  private var foreground = false
  private var socket: RelayClient.Control? = null
  private var socketCfg: WalkieConfig? = null
  private var pinger: ScheduledFuture<*>? = null
  private val scheduler = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "walkie-ctl").apply { isDaemon = true } }
  private const val PING_MS = 4_000L

  @Synchronized fun setConfig(ctx: Context, c: WalkieConfig?) {
    appCtx = ctx.applicationContext
    cfg = c
    update()
  }

  @Synchronized fun setWarm(ctx: Context, c: WalkieConfig?, on: Boolean) {
    appCtx = ctx.applicationContext
    cfg = c
    warm = on
    update()
  }

  @Synchronized fun setForeground(ctx: Context, on: Boolean) {
    appCtx = ctx.applicationContext
    if (cfg == null) cfg = Prefs.of(ctx).config
    if (on) ScreenOffCall.end(ctx)
    foreground = on
    update()
  }

  val isForeground: Boolean get() = foreground

  /** Sends on the socket if it's connected. */
  fun send(o: JSONObject): Boolean = socket?.send(o.toString()) == true

  fun latch(with: String, on: Boolean): Boolean = send(JSONObject().put("type", "latch").put("with", with).put("on", on))

  private fun update() {
    val c = cfg
    if (c == null || !(warm || foreground)) {
      close()
      return
    }
    if (socket == null || socketCfg != c) {
      close()
      socketCfg = c
      socket = RelayClient(c).openControl(onOpen = { sendHere() }, onMessage = { handle(c, it) }, onBytes = { handleBytes(it) })
      pinger = scheduler.scheduleWithFixedDelay({ ping() }, PING_MS, PING_MS, TimeUnit.MILLISECONDS)
      WalkieLog.i("ctl", "open (warm=$warm here=$foreground)")
    } else {
      sendHere()
    }
    if (!foreground) LiveLatch.state.clear() // the relay releases our latches when we stop being here
  }

  private fun close() {
    pinger?.cancel(false)
    pinger = null
    if (socket != null) {
      // Say so explicitly: a closing socket is "gone" too, but this is faster than the relay noticing.
      socket?.send("""{"type":"here","on":false}""")
      socket?.close()
      WalkieLog.i("ctl", "closed")
    }
    socket = null
    socketCfg = null
    LiveLatch.state.clear()
  }

  private fun sendHere() {
    // streams: we take live audio as binary frames on this same socket (live talk over /ctl), so a friend's
    // first word doesn't wait on a fresh /rx connection per utterance. An old relay ignores the field.
    socket?.send(JSONObject().put("type", "here").put("on", foreground).put("streams", true).toString())
  }

  private fun ping() {
    if (foreground) socket?.send("""{"type":"ping","t":${System.currentTimeMillis()}}""")
  }

  private fun handle(c: WalkieConfig, msg: JSONObject) {
    val ctx = appCtx ?: return
    when (msg.optString("type")) {
      "hello" -> RelayCaps.apply(msg.optJSONObject("caps"))
      "incoming" -> {
        val live = msg.optBoolean("live", false)
        val stream = msg.optLong("stream", -1L).let { if (it >= 0) it else null }
        val msgId = msg.getString("msgId")
        val from = msg.optString("from")
        val senderName = msg.optString("senderName", "Someone")
        val at = android.os.SystemClock.elapsedRealtime()
        // The service is running: a live stream goes straight to it — no intent round-trip (25–270 ms) per
        // utterance. Synchronous: the frames that follow this control must land in the right buffer.
        if (live && stream != null) {
          val s = WalkieService.running()
          if (s != null && s.onCtlIncoming(c, stream, msgId, from, senderName, at)) return
        }
        // No service (or it refused): start it, and let the stream's frames wait in EarlyCtl for adoption.
        val intent = Intent(if (live) WalkieService.ACTION_RX_LIVE else WalkieService.ACTION_RX)
          .putExtra(WalkieService.EXTRA_MSG_ID, msgId)
          .putExtra(WalkieService.EXTRA_FROM, from)
          .putExtra(WalkieService.EXTRA_SENDER_NAME, senderName)
          .putExtra(WalkieService.EXTRA_AT, at)
        if (stream != null) intent.putExtra(WalkieService.EXTRA_STREAM, stream)
        try {
          WalkieService.start(ctx, intent)
        } catch (e: Exception) {
          WalkieLog.i("ctl", "could not start the service for $msgId: ${e.message}")
        }
      }
      "streamEnd" -> {
        val stream = msg.optLong("stream", -1L)
        if (stream >= 0) {
          val s = WalkieService.running()
          if (s != null && s.onCtlStreamEnd(stream, msg.optString("msgId"), msg.optBoolean("truncated", false))) return
          EarlyCtl.end(stream, msg.optBoolean("truncated", false)) // the service may still be spinning up
        }
      }
      "latch" -> {
        val by = msg.optString("by")
        val with = msg.optString("with")
        val on = msg.optBoolean("on")
        val rejected = msg.optString("rejected").ifEmpty { null }
        LiveLatch.state.apply(c.deviceId, by, with, on)
        WalkieLog.i("ctl", "latch $by → $with on=$on${rejected?.let { " rejected=$it" } ?: ""}")
        WalkieBus.emit("onLatch", mapOf("by" to by, "with" to with, "on" to on, "rejected" to rejected))
        // The relay dropped my latch (rejected, or my friend left): stop the hands-free mic.
        if (by == c.deviceId && !on && ScreenOffCall.active) {
          // The call ended while the screen is off (they left, or the relay dropped it): we aren't here anymore.
          LiveLeave.leave(ctx, null)
        }
        if (by == c.deviceId && !on) {
          try {
            WalkieService.start(ctx, Intent(WalkieService.ACTION_UNLATCHED).putExtra(WalkieService.EXTRA_TO, with), foreground = false)
          } catch (e: Exception) {
            WalkieLog.i("ctl", "unlatch delivery failed: ${e.message}")
          }
        }
      }
    }
  }

  /** Binary on /ctl: a live stream frame ([u32 stream][frame]). The socket's reader thread. */
  private fun handleBytes(b: ByteArray) {
    val sf = try {
      FrameCodec.decodeStream(b)
    } catch (e: IllegalArgumentException) {
      WalkieLog.i("ctl", "bad stream frame: ${e.message}")
      return
    }
    val s = WalkieService.running()
    if (s != null && s.onCtlFrame(sf.stream, sf.frame)) return
    EarlyCtl.hold(sf.stream, sf.frame) // no stream registered yet: the service is spinning up
  }
}

/**
 * Leaving the app during a call (live talk spec §5.3, revised 2026-12-05): the call survives the screen
 * turning off (phone in a pocket, headphones in). Going Home or to another app ends it, as before. So does
 * unlocking the phone into something other than Ping ([ScreenOffCall]).
 */
object LiveLeave {
  fun onBackground(ctx: Context) {
    val latchedTo = LiveLatch.state.mine
    val screenOff = try {
      ctx.getSystemService(android.os.PowerManager::class.java)?.isInteractive == false
    } catch (_: Exception) {
      false
    }
    if (latchedTo != null && screenOff) {
      WalkieLog.i("live", "screen off on a call with $latchedTo: staying on")
      ScreenOffCall.begin(ctx)
      return
    }
    leave(ctx, latchedTo)
  }

  /** Not here anymore: the relay releases our latches; the service stops a latched mic right away. */
  fun leave(ctx: Context, latchedTo: String?) {
    ScreenOffCall.end(ctx)
    ControlLink.setForeground(ctx, false)
    if (latchedTo == null) return
    try {
      WalkieService.start(ctx, Intent(WalkieService.ACTION_UNLATCHED).putExtra(WalkieService.EXTRA_TO, latchedTo), foreground = false)
    } catch (e: Exception) {
      WalkieLog.i("live", "unlatch on leave failed: ${e.message}")
    }
  }
}

/**
 * A call going on with the screen off. When the phone is unlocked (USER_PRESENT) and Ping isn't back in
 * front within [GRACE_MS], the person went somewhere else: that's leaving. Ends on its own when Ping comes
 * back to the foreground or the call ends.
 */
object ScreenOffCall {
  @Volatile var active = false
    private set
  private var receiver: android.content.BroadcastReceiver? = null
  private val main = Handler(Looper.getMainLooper())
  private const val GRACE_MS = 1_500L

  @Synchronized fun begin(ctx: Context) {
    if (active) return
    active = true
    val app = ctx.applicationContext
    val r = object : android.content.BroadcastReceiver() {
      override fun onReceive(c: Context?, i: Intent?) {
        main.postDelayed({
          if (!active || AppVisibility.foreground) return@postDelayed
          WalkieLog.i("live", "unlocked into another app: leaving the call")
          LiveLeave.leave(app, LiveLatch.state.mine)
        }, GRACE_MS)
      }
    }
    receiver = r
    try {
      androidx.core.content.ContextCompat.registerReceiver(
        app, r, android.content.IntentFilter(Intent.ACTION_USER_PRESENT), androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
      )
    } catch (e: Exception) {
      WalkieLog.i("live", "unlock watch failed: ${e.message}")
    }
  }

  @Synchronized fun end(ctx: Context) {
    if (!active) return
    active = false
    receiver?.let { try { ctx.applicationContext.unregisterReceiver(it) } catch (_: Exception) {} }
    receiver = null
  }
}
