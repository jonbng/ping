# Playback Safety, Part 1 ("Safe by default") Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every incoming message gets one of four levels (Loud, Sound ID, Buzz, Silent), decided on the phone at wake from blockers, the audio route, home and the sleep window. Anything below Loud is held, not played.

**Architecture:** A pure Kotlin `decide(inputs)` function holds every rule and is unit-tested as a table. `InputsReader` collects the inputs at wake, in under 150 ms, from system reads, one sensor sample, the cached home state and Prefs. `WalkieService.beginRx` calls it: Loud plays as today, under a `VolumeGuard` with a fade-in. Anything else plays a knock or buzz, keeps the socket until the message ends, posts a notification and sends the relay a new `/held` ack. Every decision is logged locally and to the relay.

**Tech Stack:** Kotlin (the expo-walkie-service module, JUnit 4 JVM tests), Google Play services location (geofencing, current location), Bun relay (`bun test`), Expo/React Native app (`friends-field` space UI).

**Spec:** `docs/superpowers/specs/2026-12-05-playback-safety-design.md` (part 1 = §8 item 1).

**Base branch:** `friends-field` **after its tasks 18–21 are done** (onboarding, replay, deep link). Branch `playback-safety-1` from there.

## Global Constraints

- Loud needs positive evidence. A missing or unknown signal never raises the level (spec §2, §6.2).
- §6.1 blockers beat everything, including the manual override, except that "Loud OK" lifts the ringer, face-down and pocket caps.
- The wake path must not wait on GPS or the network. Sensor reads are capped at **150 ms** in total. A sensor that hasn't answered counts as unknown.
- Careful is the default. Careful ↔ Bold never touches §6.1.
- `/played` is sent only when the message actually played. Held messages send `/held`.
- Sound ID until sound IDs ship: a short, soft knock whose pitch is derived from the friend id. If `files/sounds/<friendId>.wav` exists, play that instead. Never fetch at wake.
- One knock or buzz per friend per **60 s**. Later held messages update the notification instead.
- Sleep windows: minutes 0–1439; start == end is invalid (Gate falls back to the default; Prefs and the UI reject it).
- Gate order as built (Task 1 + review): blockers → sleep → Quiet override → headphones (media-muted still caps) → LoudOk → Bluetooth routes → app-open (speaker only) → home → unknown place.
- Defaults: sleep **23:30–07:30** on weeknights, **01:00–10:00** on weekends. Home geofence radius **100 m**. "Close to sleep" = within **60 min** of the sleep window's start.
- Fade-in **300 ms**. Volume levels are constants in `Volume.kt`, tuned by ear on the Pixel.
- Copy: held notification "{name} is talking · tap to listen" (part 1 has no lift detection; part 2 switches to "lift to listen"). Bluetooth question "Is '{device}' headphones, a car or a speaker?". Home question "Is this home?". Sender pill "{name} will hear it later".

## Review Focus

1. **Message arrives while the phone is on silent at home, at 20:00.** Expect Buzz, not Loud (ringer cap). Test in Task 1: `ringerVibrateAtHomeCapsToBuzz`.
2. **Bluetooth earbuds paired but never confirmed, at a café.** Expect Sound ID, never Loud. Test in Task 1: `unconfirmedBtHeadphonesIsSoundId`.
3. **Just after midnight on a Saturday night.** The night belongs to Saturday, not the calendar day (Sunday), so the weekend window applies: with the default 01:00 start, Sun 00:30 is not sleep; with a 00:00 start it is Silent. Test in Task 1: `saturdayAfterMidnightUsesWeekendWindow`.
4. **Sensors don't answer within 150 ms during a Doze wake.** Expect at most Sound ID. Test in Task 1: `unknownSensorsCapAtSoundId`.
5. **The user presses volume-down during a Loud playback.** Expect Talkie not to restore its volume over theirs afterwards. Test in Task 5: `doesNotRestoreAfterUserChange`.

---

### Task 1: The decision function

**Files:**
- Create: `mobile/modules/expo-walkie-service/android/src/main/java/expo/modules/walkieservice/Gate.kt`
- Test: `mobile/modules/expo-walkie-service/android/src/test/java/expo/modules/walkieservice/GateTest.kt`

**Interfaces:**
- Produces:
  - `enum class Level { SILENT, BUZZ, SOUND_ID, LOUD }`. Order matters: the caps use `minOf`.
  - `enum class Route { SPEAKER, WIRED, BT_HEADPHONES, BT_HEADPHONES_UNCONFIRMED, BT_CAR, BT_SPEAKER, BT_UNKNOWN }`
  - `enum class Ringer { NORMAL, VIBRATE, SILENT }`
  - `data class Window(val startMin: Int, val endMin: Int)` (minutes since midnight, may cross midnight)
  - `data class SleepWindows(val weeknight: Window, val weekend: Window)` with `companion val DEFAULT = SleepWindows(Window(23*60+30, 7*60+30), Window(60, 10*60))`
  - `sealed class Override { data class LoudOk(val untilMs: Long); data class Quiet(val untilMs: Long); object QuietUntilHome }`
  - `data class Inputs(val now: LocalDateTime, val nowMs: Long, val dnd: Boolean, val inCall: Boolean, val otherRecording: Boolean, val ringer: Ringer, val mediaVolumeZero: Boolean, val faceDown: Boolean?, val inPocket: Boolean?, val route: Route, val atHome: Boolean?, val appVisible: Boolean, val override: Override?, val bold: Boolean, val sleep: SleepWindows)`
  - `data class Decision(val level: Level, val rule: String, val caps: List<String>)`
  - `fun decide(i: Inputs): Decision`
  - `fun inSleep(now: LocalDateTime, s: SleepWindows): Boolean` and `fun minutesUntilSleep(now: LocalDateTime, s: SleepWindows): Int`

`decide` in this order (the first match sets `rule`):
1. `inCall` → SILENT `"blocker:call"`. `otherRecording` → `"blocker:recording"`. `dnd` → `"blocker:dnd"`.
2. `inSleep && route !in {WIRED, BT_HEADPHONES}` → SILENT `"blocker:sleep"`.
3. `route in {WIRED, BT_HEADPHONES}` → LOUD `"headphones"`. No caps.
4. Evidence: an expired override counts as none, and `QuietUntilHome` is expired when `atHome == true`.
   `Quiet`/`QuietUntilHome` → BUZZ `"override:quiet"`
   · `LoudOk` → LOUD `"override:loud"`
   · `appVisible` → LOUD `"app-open"`
   · `BT_HEADPHONES_UNCONFIRMED` → SOUND_ID `"bt:unconfirmed"`
   · `BT_CAR` → Bold ? LOUD : SOUND_ID, `"bt:car"`
   · `BT_SPEAKER`/`BT_UNKNOWN` → BUZZ `"bt:speaker"`/`"bt:unknown"`
   · `atHome == true` → (Bold or `minutesUntilSleep > 60`) ? LOUD : SOUND_ID, `"home"`
   · otherwise BUZZ `"unknown-place"`.
5. Caps (each one applied is added to `caps`):
   - `ringer != NORMAL` → at most BUZZ (`"ringer"`), unless the override is LoudOk.
   - `faceDown == true` → at most BUZZ (`"face-down"`), unless LoudOk or `appVisible`. The same for `inPocket == true` (`"pocket"`).
   - `mediaVolumeZero` → at most BUZZ (`"media-muted"`).
   - `faceDown == null || inPocket == null` → at most SOUND_ID (`"sensors-unknown"`), unless LoudOk or `appVisible`.

Sleep nights: a night belongs to the evening it starts on. Friday and Saturday nights use `weekend`. A time before `endMin` belongs to the previous day's night.

- [ ] **Step 1: Write the failing tests** in `GateTest.kt`. Use a helper `inputs(...)` with safe defaults: Tue 2026-12-01 19:00, everything false, `NORMAL`, sensors `false`, `SPEAKER`, `atHome = null`, no override, Careful, `DEFAULT`. Name each test and give its expected `level` / `rule`:
  - `callIsSilentEvenWithHeadphones` (WIRED, inCall) → SILENT `blocker:call`
  - `dndBeatsLoudOverride` → SILENT `blocker:dnd`
  - `sleepIsSilentWithoutHeadphones` (Tue 23:45) → SILENT `blocker:sleep`
  - `sleepAllowsConfirmedHeadphones` (Tue 23:45, BT_HEADPHONES) → LOUD `headphones`
  - `saturdayAfterMidnightUsesWeekendWindow`: Sun 00:30 is not sleep (the weekend window starts 01:00; the weeknight one would have said sleep). Sun 01:00 is sleep. Mon 00:30 (Sunday night, weeknight window) → SILENT. Sat 23:45 (Saturday night, weekend window starting 01:00) → not sleep.
  - `homeAwakeIsLoud` (atHome, 19:00) → LOUD `home`
  - `homeCloseToSleepIsSoundIdWhenCareful` (atHome, Tue 22:45) → SOUND_ID. The same with `bold` → LOUD.
  - `unknownPlaceIsBuzz` → BUZZ `unknown-place`. Also with `atHome = null`.
  - `unconfirmedBtHeadphonesIsSoundId` → SOUND_ID `bt:unconfirmed`
  - `carIsSoundIdCarefulLoudBold`
  - `btSpeakerIsBuzzEvenAtHome` → BUZZ `bt:speaker`
  - `ringerVibrateAtHomeCapsToBuzz` → BUZZ, caps `["ringer"]`
  - `loudOkLiftsRingerButNotMediaMuted`: LoudOk + VIBRATE → LOUD. LoudOk + mediaVolumeZero → BUZZ.
  - `expiredLoudOkIsIgnored` (untilMs < nowMs) → BUZZ `unknown-place`
  - `quietUntilHomeExpiresAtHome` → LOUD `home`. Away from home → BUZZ `override:quiet`.
  - `appOpenIsLoudButRingerStillCaps`: appVisible → LOUD `app-open`. appVisible + SILENT ringer → BUZZ.
  - `faceDownCapsToBuzz`, `pocketCapsToBuzz`
  - `unknownSensorsCapAtSoundId` (atHome, faceDown = null) → SOUND_ID, caps `["sensors-unknown"]`

- [ ] **Step 2: Run, expect a compile failure**
Run: `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest --tests '*GateTest*'`
Expected: FAIL (unresolved `decide`).

- [ ] **Step 3: Implement `Gate.kt`** with the types and the order above. Pure Kotlin: `java.time` only, no Android imports.

- [ ] **Step 4: Run the tests**, expect PASS.

- [ ] **Step 5: Commit** `feat(android): playback level decision (gate)`

---

### Task 2: Safety settings in Prefs

**Files:**
- Modify: `.../walkieservice/Prefs.kt`
- Test: `.../test/.../PrefsTest.kt`

**Interfaces:**
- Consumes: `SleepWindows`, `Window`, `Override` (Task 1).
- Produces, on `Prefs` (values stored as JSON strings or plain values in the existing `KeyValueStore`):
  - `var sleep: SleepWindows` (default `SleepWindows.DEFAULT`)
  - `var bold: Boolean` (default false)
  - `var home: Home?` with `data class Home(val lat: Double, val lon: Double, val radiusM: Float, val bssids: Set<String>)`
  - `var atHomeGeofence: Boolean?` plus `var atHomeUpdatedMs: Long` (written by the geofence receiver, Task 4)
  - `fun btKind(address: String): BtKind?`, `fun setBtKind(address: String, kind: BtKind)` with `enum class BtKind { HEADPHONES, CAR, SPEAKER }`
  - `var override: Override?`
  - `fun lastKnockMs(friendId: String): Long`, `fun setLastKnockMs(friendId: String, ms: Long)`
  - `fun heldCount(friendId: String): Int`, `fun setHeldCount(friendId: String, n: Int)` (reset when the held notification is opened or dismissed)
  - `var safetyOnboarded: Boolean`
  - `fun nightBssidSeen(bssid: String, nightKey: String)` and `fun nightsSeen(bssid: String): Int` (distinct night keys, keep the last 7)

- [ ] **Step 1: Failing tests**, each over a fresh `Prefs(store)` on the same `InMemoryKeyValueStore` (the cold-process pattern): `sleepDefaultsAndRoundTrips`, `homeRoundTripsWithBssids`, `btKindPerAddress`, `overrideRoundTripsAllThreeKinds`, `nightsSeenCountsDistinctNights` (the same night twice counts once, three nights count 3).
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement** with `org.json`, like the existing config.
- [ ] **Step 4: Run**, expect PASS.
- [ ] **Step 5: Commit** `feat(android): persist playback safety settings`

---

### Task 3: Reading the inputs at wake

**Files:**
- Create: `.../walkieservice/InputsReader.kt`, `.../walkieservice/AppVisibility.kt`
- Modify: `.../walkieservice/WalkieModule.kt` (set `AppVisibility.foreground` in `OnActivityEntersForeground` / `OnActivityEntersBackground`)
- Modify: `mobile/modules/expo-walkie-service/android/src/main/AndroidManifest.xml` (add `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`, `ACCESS_WIFI_STATE`, `BLUETOOTH_CONNECT`)
- Test: `.../test/.../InputsReaderTest.kt` (pure helpers only)

**Interfaces:**
- Consumes: `Inputs`, `Route`, `Ringer` (Task 1); `Prefs` safety fields (Task 2).
- Produces:
  - `object AppVisibility { @Volatile var foreground: Boolean = false }`. A cold wake process means false.
  - `class InputsReader(ctx: Context, prefs: Prefs) { fun read(): Inputs }`, blocking and at most about 150 ms. Call it off the main thread.
  - Pure helpers (`internal`, tested):
    - `fun isFaceDown(z: Float): Boolean` (z < −7.0 m/s²)
    - `fun isInPocket(proximityNear: Boolean, lux: Float?): Boolean` (near, and lux null or < 10)
    - `fun routeFor(types: List<Int>, btAddress: String?, kind: BtKind?): Route`. `AudioDeviceInfo.TYPE_WIRED_HEADPHONES`/`WIRED_HEADSET`/`USB_HEADSET` → WIRED. `BLUETOOTH_A2DP`/`BLE_HEADSET` → the kind's route, or `BT_HEADPHONES_UNCONFIRMED` if unconfirmed and the device class guess (Task 4) says headphones, otherwise `BT_UNKNOWN`. Nothing else → SPEAKER.
    - `fun atHome(bssid: String?, home: Home?, geofence: Boolean?, geofenceAgeMs: Long): Boolean?`. A BSSID in `home.bssids` → true. Otherwise the geofence value if it's younger than 6 h. Otherwise null.

Sources inside `read()`: `NotificationManager.currentInterruptionFilter`; `AudioManager.mode`, `ringerMode`, `getStreamVolume(STREAM_MUSIC) == 0`, `activeRecordingConfigurations` (any not from our uid); `getDevices(GET_DEVICES_OUTPUTS)`; one sample each from `TYPE_ACCELEROMETER`, `TYPE_PROXIMITY` and `TYPE_LIGHT`, registered together and collected on a `CountDownLatch` with a 150 ms timeout (a missing one → null); the current BSSID from `WifiManager.connectionInfo.bssid` (requires location; `"02:00:00:00:00:00"` or null → null).

- [ ] **Step 1: Failing tests** for the three helpers: `faceDownThreshold`, `pocketNeedsNearAndDark`, `wiredIsWired`, `confirmedBtUsesKind`, `unconfirmedBtGuessedHeadphonesIsUnconfirmed`, `homeBssidWinsOverStaleGeofence`, `staleGeofenceIsUnknown`.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run**, expect PASS.
- [ ] **Step 5: Pixel check.** Temporarily log `read()` with its duration at each wake (`bun run inject --to B ...`). Expected: under 160 ms, sensors not null with the screen off, and BSSID present with location "all the time" granted.
- [ ] **Step 6: Commit** `feat(android): read playback inputs at wake`

---

### Task 4: Home and Bluetooth questions

**Files:**
- Modify: `mobile/modules/expo-walkie-service/android/build.gradle` (add `com.google.android.gms:play-services-location:21.3.0`)
- Create: `.../walkieservice/Home.kt` (`HomeSetup`, `GeofenceReceiver`, `NightCheck` alarm and receiver)
- Create: `.../walkieservice/Questions.kt` (notification channel `questions`, the Bluetooth and home questions, `AnswerReceiver`)
- Create: `.../walkieservice/BtWatcher.kt` (manifest receiver for `BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED`)
- Modify: `AndroidManifest.xml` (the receivers)
- Test: `.../test/.../QuestionsTest.kt`

**Interfaces:**
- Consumes: Prefs `home`, `atHomeGeofence`, `btKind`, `nightBssidSeen`/`nightsSeen`, `sleep` (Task 2).
- Produces:
  - `HomeSetup.markHomeHere(ctx): Boolean` (suspend or callback): one `getCurrentLocation(PRIORITY_HIGH_ACCURACY)` plus the current BSSID → `prefs.home`, then registers a 100 m geofence (ENTER|EXIT, never expiring) → `GeofenceReceiver` writes `atHomeGeofence`/`atHomeUpdatedMs`. It also re-registers after boot (`BOOT_COMPLETED`) and when the app opens.
  - `NightCheck.schedule(ctx)`: a daily inexact `setAndAllowWhileIdle` alarm 60 min after the sleep start. If there's no home: record the BSSID with `nightBssidSeen(bssid, nightKey)`. Once `nightsSeen >= 2`, post "Is this home?" (Yes → `markHomeHere`, No → stop asking about that BSSID).
  - `Questions.askBtKind(ctx, address, name)` posts "Is '{name}' headphones, a car or a speaker?" with three actions → `prefs.setBtKind`. It's posted on the first connect of an address with no kind, outside any daily limit.
  - Pure: `fun guessBtHeadphones(major: Int, deviceClass: Int): Boolean` (`AUDIO_VIDEO_HEADPHONES`, `AUDIO_VIDEO_WEARABLE_HEADSET`, `AUDIO_VIDEO_HANDSFREE` → true; `AUDIO_VIDEO_CAR_AUDIO`, `AUDIO_VIDEO_LOUDSPEAKER` → false), and `fun nightKey(now: LocalDateTime, s: SleepWindows): String` (the date the night started on).

- [ ] **Step 1: Failing tests** `guessHeadphonesFromClass`, `carAndSpeakerAreNotHeadphones`, `nightKeyAfterMidnightIsPreviousDay`.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Pixel check.** Connect a Bluetooth device you've never connected before. Expected: the question appears; answering "speaker" stores it, and the next wake logs route `BT_SPEAKER`. `adb shell dumpsys location | grep -i geofence` shows the home geofence after `markHomeHere`.
- [ ] **Step 6: Commit** `feat(android): home geofence, night home check, bluetooth kind questions`

---

### Task 5: Volume guard and fade-in

**Files:**
- Create: `.../walkieservice/Volume.kt`
- Modify: `.../walkieservice/Player.kt` (fade-in, plus an `attributes` parameter defaulting to the current USAGE_MEDIA/SPEECH)
- Test: `.../test/.../VolumeTest.kt`

**Interfaces:**
- Produces:
  - `object VolumeLevels { const val SPEAKER = 0.45f; const val HEADPHONES = 0.35f; const val KNOCK_SPEAKER = 0.2f }` (fractions of the music stream's max index; tune by ear)
  - `fun targetIndex(fraction: Float, max: Int): Int` (rounded, at least 1)
  - `class VolumeGuard(private val am: AudioVolume) { fun apply(fraction: Float); fun restore() }`, with `interface AudioVolume { fun get(): Int; fun set(i: Int); val max: Int }` so it can be tested. `apply` remembers the previous index and the one it set. `restore` puts the previous one back **only if** the current index still equals the one it set.
  - `fun fadeGain(msSinceStart: Long, fadeMs: Long = 300): Float` (linear 0→1, clamped). `Player` calls `track.setVolume(fadeGain(...))` on each written frame until it reaches 1.

- [ ] **Step 1: Failing tests** `targetIndexRoundsAndFloorsAtOne`, `restoresPreviousVolume`, `doesNotRestoreAfterUserChange`, `fadeGainRampsOver300ms` (0 → 0f, 150 → 0.5f, 300 and 900 → 1f).
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Commit** `feat(android): own playback volume with restore and fade-in`

---

### Task 6: Knock, buzz and the held notification

**Files:**
- Create: `.../walkieservice/Knock.kt`, `.../walkieservice/HeldNotifier.kt`
- Test: `.../test/.../KnockTest.kt`

**Interfaces:**
- Consumes: `VolumeGuard`, `VolumeLevels` (Task 5); Prefs `lastKnockMs`/`heldCount` (Task 2).
- Produces:
  - `fun knockPitchHz(friendId: String): Int`: stable, between 440 and 880, from a hash of the id.
  - `fun buzzPattern(friendId: String): LongArray`: stable, 2–4 pulses of 40–120 ms each, total under 600 ms.
  - `fun shouldKnock(nowMs: Long, lastMs: Long): Boolean` (`nowMs - lastMs >= 60_000`)
  - `Knock.play(ctx, friendId, level: Level)`: SOUND_ID → `files/sounds/<friendId>.wav` if it exists, else a 2-note 250 ms sine knock at `knockPitchHz`, through `VolumeGuard(KNOCK_SPEAKER)` with a 30 ms fade; BUZZ → `Vibrator.vibrate(VibrationEffect.createWaveform(buzzPattern, -1))`; SILENT → nothing.
  - `HeldNotifier.post(ctx, friendId, name, count)`: channel `held` (default importance, no sound and no vibration of its own); title "{name} is talking · tap to listen" for a count of 1, "{count} messages from {name}" otherwise; tapping opens `talkie://friend/<friendId>?replay=latest`; one notification per friend, updated in place, using the same pattern as `MissedNotifier`.

- [ ] **Step 1: Failing tests** `pitchIsStableAndInRange`, `buzzPatternIsStableAndShort`, `throttleIs60s`, `heldTextSingularAndPlural`.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Commit** `feat(android): knock, buzz and held notification`

---

### Task 7: The relay's `/held` ack, `held` event and decision log

**Files:**
- Modify: `server/src/deliveryQueue.ts`, `server/src/server.ts`, `server/src/events.ts`
- Test: `server/test/deliveryQueue.test.ts`, `server/test/server.test.ts`

**Interfaces:**
- Produces:
  - `FinishReason` gains `"held"`. `DeliveryQueue.onHeld(receiverId, msgId)` finishes the current message like `onPlayed`.
  - `onFinished` with `"held"` → no missed push (the same early return as `"played"`).
  - `POST /held {deviceId, msgId}` (auth like `/played`) → `queue.onHeld`. It doesn't mark the message heard. It emits `{type: "held", msgId, from, to}` to **both** users.
  - `ServerEvent` gains `{ type: "held"; msgId: string; from: string; to: string }`.
  - `POST /metrics/decision {deviceId, msgId, decision}` (auth required) appends `{at, deviceId, msgId, ...decision}` as one line to `.data/decisions.jsonl`, returning 204.

- [ ] **Step 1: Failing tests**:
  - queue: `held frees the queue and wakes the next message`
  - server: `/held sends no missed push and leaves the message unheard` (fake router: `notifyMissed` never called after the grace period; `GET /friends` unheard stays 1); `/held emits a held event to sender and receiver`; `/held from another user is 403`; `/metrics/decision appends a line`.
- [ ] **Step 2: Run** `cd server && bun test`, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Commit** `feat(relay): held ack, held event, decision log`

---

### Task 8: Wire the gate into the receive path

**Files:**
- Modify: `.../walkieservice/WalkieService.kt` (`beginRx`, `finishRx`, new `HeldSession`)
- Modify: `.../walkieservice/JitterBuffer.kt` (add `@Synchronized fun isEnded(): Boolean`)
- Create: `.../walkieservice/DecisionLog.kt`
- Test: `.../test/.../JitterBufferTest.kt`, `.../test/.../DecisionLogTest.kt`

**Interfaces:**
- Consumes: `decide`, `InputsReader`, `VolumeGuard`, `Knock`, `HeldNotifier`, relay `/held` and `/metrics/decision`.
- Produces:
  - `fun decisionJson(msgId: String, i: Inputs, d: Decision, readMs: Long): JSONObject`: every `Inputs` field (with `override` as `{kind, untilMs}`), plus `level`, `rule`, `caps` and `readMs`.
  - `DecisionLog.record(ctx, client, json)`: appends to `files/decisions.jsonl` (keep the last 500 lines), then posts `/metrics/decision`. Fire-and-forget.
  - `DecisionLog.recent(ctx, n): List<String>` (for the why view, Task 10).

`beginRx` flow. The socket keeps opening in parallel exactly as today; the decision runs on a worker thread:
- **LOUD:** `VolumeGuard.apply(SPEAKER or HEADPHONES by route)`, `player.start()`. `finishRx` calls `guard.restore()` and posts `/played` as today.
- **Otherwise:** `HeldSession`. If `shouldKnock`, `Knock.play`, then update `lastKnockMs`. Increment `heldCount`, then `HeldNotifier.post`. Poll `buffer.isEnded()` every 50 ms (give up after 120 s), then post `/held`, close the pipe, and run the same scheduler-finish/teardown as `finishRx`, without `/played`. Emit `onTransmissionHeld {msgId, from, level}` on `WalkieBus` (add it to `Events(...)`).
- Every wake calls `DecisionLog.record`.

- [ ] **Step 1: Failing tests** `isEndedTrueAfterMarkEndedEvenWithFramesQueued`, `decisionJsonHasEveryInputAndTheRule`.
- [ ] **Step 2: Run**, FAIL. **Step 3: Implement.** **Step 4: Run** all module tests: `./gradlew :expo-walkie-service:testDebugUnitTest`, PASS.
- [ ] **Step 5: Pixel check with inject:** (a) at home, ringer normal, 19:00 → it plays, and the relay has a decision line with rule `home`; (b) ringer on vibrate → buzz plus the notification, the relay logs `/held`, no missed push after 30 s, the message is unheard in the app; (c) three injects within 60 s with vibrate on → one buzz and "3 messages from …"; (d) the Loud path's latency `total` is within 50 ms of the baseline (`bun run bench --n 10`).
- [ ] **Step 6: Commit** `feat(android): decide playback level at wake; hold quiet messages`

---

### Task 9: Override tile and module API

**Files:**
- Create: `.../walkieservice/OverrideTile.kt` (`TileService`)
- Modify: `AndroidManifest.xml` (the tile service, `BIND_QUICK_SETTINGS_TILE`), `.../walkieservice/WalkieModule.kt`
- Modify: `mobile/modules/expo-walkie-service/src/` TS bindings (the module's existing typed wrapper)

**Interfaces:**
- Consumes: Prefs (Task 2), `HomeSetup` (Task 4), `Knock` (Task 6), `DecisionLog.recent` (Task 8).
- Produces the module functions:
  - `setSleep({weeknight:{start,end}, weekend:{start,end}})` (minutes), `getSafety()` → `{sleep, bold, hasHome, override, onboarded}`
  - `setBold(bold: boolean)`, `setSafetyOnboarded(done: boolean)`
  - `markHomeHere(): Promise<boolean>`
  - `setOverride(kind: "loud" | "quiet" | "quietUntilHome" | null, minutes?: number)`
  - `playSampleKnock()`: plays the knock for a fixed id `"sample"`.
  - `getRecentDecisions(n: number): Promise<string[]>`
  - Event `onTransmissionHeld`
- The tile cycles Auto → Loud OK 1 h → Quiet 1 h → Auto. Its label shows the current state and the remaining time.

- [ ] **Step 1: Implement.** **Step 2: Pixel check:** add the tile; Loud OK 1 h with the ringer on vibrate → the next inject plays (rule `override:loud`); Quiet 1 h at home → buzz.
- [ ] **Step 3: Commit** `feat(android): override tile and safety module API`

---

### Task 10: App: onboarding, You state, sender pill, why view

**Files:**
- Create: `mobile/src/space/SafetySteps.tsx` (the onboarding steps), `mobile/src/space/safetyPermissions.ts`
- Modify: `mobile/src/space/Space.tsx` (run the steps after the existing permissions step, and once for users where `getSafety().onboarded` is false), the You state (the "set this as home" button and the override row), the talking pill (`held` event → "{name} will hear it later"), the debug route (the why list), and the deep link handler (`?replay=latest` → replay that friend's newest unheard message)
- Modify: `mobile/src/api/events.ts` + store (the `held` event type)
- Test: `mobile/src/api/events.test.ts` (the `held` event parses into the store)

**Interfaces:**
- Consumes: the Task 9 module API, the Task 7 `held` event.
- The onboarding steps (spec §6.6) stay in the same space with no new screens, one short line each:
  1. "Talkie decides when it's OK to play out loud." Request fine location → then background location ("Allow all the time", which opens settings on Android 11+) → `BLUETOOTH_CONNECT`. A denial continues.
  2. "Are you home right now?" Yes → `markHomeHere()`. No → continue.
  3. "When do you usually sleep?" Two time ranges with the defaults from Global Constraints → `setSleep`.
  4. Careful ↔ Bold → `setBold`.
  5. "Here's what a knock sounds like" → `playSampleKnock()`. Then `setSafetyOnboarded(true)`.

- Added after the Tasks 1–9 reviews:
  - Opening a friend's Focus (or handling `?replay=latest`) calls `Walkie.clearHeld(friendId)`. Tapping the notification doesn't reset the count by itself.
  - Replaying a held message from the notification or history must play at Talkie's capped volume (spec §6.4–§6.5). Either route it through a native replay that takes a `VolumeSession` lease, or cap the `expo-audio` player's volume to the same level. A Loud OK override doesn't matter here: the user asked for this replay.
  - `setOverride("quietUntilHome")` rejects with `E_NO_HOME` when no home is saved, so the UI shows that option only once home is set.

- [ ] **Step 1: Failing test** `held event is stored and clears the hears-you pill`. **Step 2: Run** `cd mobile && npx jest src/api`, FAIL. **Step 3: Implement.** **Step 4: Run**, PASS.
- [ ] **Step 5: Device check** on the Pixel and the emulator: a fresh install goes through all five steps; an existing install sees them once; the sender sees "B will hear it later" when B's ringer is on vibrate; tapping the held notification opens Focus and replays; the debug screen lists the last decisions, one line each ("BUZZ · ringer · unknown-place").
- [ ] **Step 6: Commit** `feat(app): safety onboarding, override, held pill, why view`

---

### Task 11: Field trial

**Files:**
- Modify: `README.md` (a "Playback safety" section: how to read `files/decisions.jsonl` and `.data/decisions.jsonl`, and the tile)

- [ ] **Step 1:** Run the scenario table on the Pixel with `inject`, and write down the level and rule for each. Expected values:

| Situation | Expected |
|---|---|
| Home, 19:00, ringer normal, face up | LOUD `home` |
| Home, 22:45, Careful | SOUND_ID `home` |
| Home, 23:45, no headphones | SILENT `blocker:sleep` |
| Wired headphones, 23:45 | LOUD `headphones` |
| Away from home, ringer normal | BUZZ `unknown-place` |
| Home, phone face down | BUZZ, caps `face-down` |
| Home, phone in a pocket | BUZZ, caps `pocket` |
| Home, DND on | SILENT `blocker:dnd` |
| Talkie open on screen, away from home | LOUD `app-open` |

- [ ] **Step 2:** `bun run bench --n 10` to confirm Loud-path latency hasn't regressed (median `total` within 50 ms of the last recorded run).
- [ ] **Step 3: Commit** `docs: playback safety section in README`
