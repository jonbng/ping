# Talkie v0 — design (architecture + milestone 1 in detail)

Status: approved · 2026-11-30

> **Current scope: Android proof of concept.** The first build is the relay plus the Android spike (M1a), tested on one Google Pixel 8 Pro. The iOS design (§6.2) is kept so the architecture stays cross-platform, but iOS work (M1b) is deferred until after the PoC review.

## 1. Intent

A voice-first messaging app for friends. You hold a button and talk, and your friend hears you on their phone even when it's locked and the app has been killed, as long as their "door" allows it. The thing to prove first is **cold-wake live audio with no lost first words**. If that doesn't work reliably on real phones, nothing else matters. Milestone 1 exists to answer that question on both iOS and Android.

The full product concept (doors, sound IDs, orbs, frequencies, transcripts, TTS for typed text) is in the original brief. This doc fixes the architecture those features sit on and specifies milestone 1 well enough to build. Milestones 3–5 each get their own short design pass when they start.

## 2. Goals, non-goals, anti-goals

**Goals (v0)**
- Live push-to-talk between friends. The receiver hears it without opening the app.
- The server decides delivery (live vs. voice note) from the receiver's door status.
- Voice notes plus transcripts (stub provider) when live delivery isn't possible.
- Bold, playful UI (orbs, sound IDs, color themes) in milestone 5.

**Non-goals (v0)**
- Voice cloning (never). Typed-message TTS comes later.
- Full-duplex conversations. PTT is half-duplex by nature.
- A web or desktop client.

**Anti-goals (a failure even if it "works")**
- Using VoIP/PushKit pushes, the legacy PTT PushKit entitlement, or a silent background-audio loop to fake background delivery. The iOS 26 SDK disables the legacy entitlement, and App Review rejects these.
- Losing the start of a message because the receiver was still waking up.
- An always-on Android service that drains the battery or breaks Play policy for its declared foreground-service type.

## 3. Constraints

- **Dev machine is Linux, no Mac.** iOS builds go through EAS cloud builds (`eas build --profile development --platform ios`) and install on registered devices via an ad hoc link. iOS device logs come from `idevicesyslog` (libimobiledevice). Android builds locally (Android SDK, adb and an NDK are already installed). The default JDK is 25; local Android builds use the installed JDK 21 via `JAVA_HOME`.
- **iOS:** the PushToTalk framework requires iOS 16+ and real devices (it doesn't work in the Simulator). It needs a paid Apple Developer account.
- **Android:** min SDK 26 (Expo default), target the latest API level. Foreground-service-type rules are those of Android 14+ (see §6.3).
- **Expo:** latest SDK at scaffold time, Expo Router, TypeScript, `expo-dev-client`. Local native modules go in `/modules` and use the Expo Modules API, each with its own config plugin.
- **Test devices (PoC):** one Google Pixel 8 Pro (stock Android, so no OEM app-killer quirks, and API ≥ 29 so the Opus encoder is available). The second party is played by an **Android emulator** on this Linux machine running the same app (a Google Play system image, so FCM works and the host mic is available), and/or by the relay **inject script**. iOS needs 2 iPhones (iOS 16+) when M1b starts.
- **Accounts:** you have Apple Developer and Google Play accounts. Neither is needed for the PoC, since it's sideloaded via adb.
- **Android package name / iOS bundle ID:** `com.jonathanbangert.talkie` (decided 2026-11-30), also the future iOS bundle ID.

## 4. Approaches considered (transport for live audio)

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Buffered relay.** The sender streams audio frames over a WebSocket to our own server, which buffers from the moment the button is pressed and sends the wake push. The receiver's native code connects and plays from frame 0, then follows the live tail. | No lost words, works from a cold wake without JS, and the stored stream becomes the voice note. Cost: roughly 0.5–1.5 s mouth-to-ear on cold wake (estimate; the spike measures it). We own jitter and reconnect handling. |
| B | LiveKit (WebRTC SFU) as in the original brief | Lowest latency when both sides are already connected. But it doesn't buffer, so the first words are lost on cold wake. The RN SDK runs in JS and manages AVAudioSession itself, which conflicts with PushToTalk owning activation. Using the Swift SDK natively would ship two copies of WebRTC alongside `react-native-webrtc`. |
| C | Relay now, LiveKit later for "both apps open" live chat | Deferred. Revisit only if relay latency feels bad when both people are in the foreground. |

**Picked: A** (confirmed 2026-11-30). LiveKit is out of v0, and no LiveKit account is needed.

## 5. Architecture overview

```
 Sender phone                         Relay (Bun/TS)                         Receiver phone
 ───────────                          ──────────────                         ──────────────
 press ─► WS /tx  "start{to,msgId}" ─► create msg buffer ─► wake push ─────► OS wakes app (native)
 mic frames ─────────────────────────► append + fan out                       │
 release ─► "end"  ──────────────────► mark complete      ◄── WS /rx/msgId ──┘ connect immediately
                                      replay from frame 0, then live tail ──► jitter buffer ─► speaker
                                                                              (play only after OS says audio active)
```

- **Relay server** (`/server`, TypeScript, run with Bun): WebSocket audio relay, in-memory message buffers, APNs + FCM push senders, latency-metrics endpoint. In milestone 3 it gains Supabase JWT verification and delivery decisions. In milestone 4 finished buffers are persisted to Supabase Storage as voice notes.
- **Supabase** (from milestone 3): auth, Postgres (users, friendships, door status, messages), Storage (voice notes), Realtime (presence and door status).
- **Mobile app** (`/app`, Expo): UI and session state in JS. All time-critical audio work (capture, encode, network, decode, playback, push handling) is native, so it works when the app is woken from a killed state before or without the JS runtime.
- **Native modules:** `modules/expo-push-to-talk` (iOS) and `modules/expo-walkie-service` (Android). Both implement the same relay protocol and expose the same-shaped TypeScript API where they can (§6.4).

### 5.1 Relay protocol (v0)

- `GET /tx` (WebSocket, sender). The first text frame is `{"type":"start","msgId":uuid,"from":userId,"to":userId,"codec":"pcm16/16000"|"opus/48000","clientPressAt":ms}`. Then come binary frames, each `[u32 seq][u32 captureOffsetMs][payload]`. The last text frame is `{"type":"end"}`. The server sends the wake push **on "start", before any audio arrives**, so the push overlaps the sender's mic warm-up.
- `GET /rx/:msgId` (WebSocket, receiver). The server replays all buffered frames immediately, then forwards new frames live, then sends `{"type":"end"}` and closes. If the message isn't known yet (a race), it waits up to 5 s for "start".
- `POST /metrics` takes latency marks from devices (§7).
- Buffers stay in memory for 10 minutes after "end" (persistence comes in milestone 4).
- Auth in milestone 1: a shared dev secret plus hardcoded device identities (`A`, `B`, …). Each device registers its push token via `POST /register {deviceId, platform, token}`.
- **Overlapping messages: queue (decided 2026-11-30).** The relay keeps a FIFO queue per receiver, ordered by when "start" arrived. It sends the wake push for the next message only after the current one is finished: the receiver POSTs `/played {msgId}` when its buffer drains, with a fallback of 5 s after "end" if no ack arrives. If the receiver is itself transmitting (it has an open `/tx`), incoming messages also wait until its "end". So nobody is cut off mid-sentence, and the iOS rule "stop transmitting before accepting a remote speaker" never fires in normal use. Audio for queued messages still streams into the relay buffer immediately, so nothing is lost while waiting. Two people pressing at once just means each message queues behind the other person's transmission. Both are delivered, and a queued message counts as delivered when it plays.
- **Codec:** milestone 1 starts with raw PCM16 at 16 kHz mono (~32 KB/s), which removes the codec as a risk while we prove wake and playback. Once that works, switch to Opus within milestone 1, using built-in OS codecs (iOS `AVAudioConverter` with `kAudioFormatOpus`, Android `MediaCodec` Opus; the encoder needs API 29+, so below that keep PCM). If iOS's built-in Opus *encoder* turns out not to work, we bundle libopus. The `codec` field lets both coexist. Opus is a stretch step in M1, not a gate (§7).

## 6. Milestone 1 — cold-wake spike (iOS + Android)

Order: **relay → Android module → iOS module**. Android first because it builds and debugs locally on this machine (fast loop), which shakes out the relay protocol before the slower EAS cloud loop for iOS. Because both talk to the same relay, iOS ↔ Android works as soon as both sides exist. Most of the original milestone 2 is absorbed here.

Review gates: **M1a (the PoC)** = relay + Android spike (Pixel 8 Pro + emulator), stop for review. **M1b** (deferred) = iOS spike (two iPhones) + cross-platform, stop for review.

PoC test directions:
- **Pixel as receiver (the one that matters):** emulator or inject script → Pixel, across foreground / backgrounded / killed (swiped from recents) + locked, cold and warm.
- **Pixel as sender:** Pixel → emulator with the emulator app in the foreground. This checks capture, the talk cue and `Tmic`; cold wake on the emulator isn't representative, so it isn't a gate.

### 6.1 Spike app

One screen, throwaway UI:
- Device identity picker (A/B/C/D), relay URL, "Register" (shows push token status).
- "Join channel" (iOS needs a foreground user action to join).
- A large hold-to-talk button targeting the chosen peer.
- A live log list plus the last latency breakdown.
- A "warm mode" toggle on Android (see §6.3).

### 6.2 iOS — `expo-push-to-talk`

Verified against Apple's current PushToTalk docs (2026-11-30):
- **Channel manager at launch.** An `ExpoAppDelegateSubscriber` calls `PTChannelManager.channelManager(delegate:restorationDelegate:)` in `didFinishLaunching` and stores the shared instance. Apple says that if it isn't created at launch, the system tears down channels and push delivery. The restoration delegate's `channelDescriptor(restoredChannelUUID:)` returns a cached descriptor quickly, with no network.
- **One channel per user** ("my inbox"). Only one PTT channel can be active system-wide, and joining requires the foreground plus a user action. The push says who is talking, so it's one channel per user, not one per friend.
- **Ephemeral token.** It arrives via `channelManager(_:receivedEphemeralPushToken:)`, changes on every join, and is forwarded to JS and also POSTed natively to `/register`, so registration works even before JS is up.
- **Transmit.** JS calls `startTransmitting(to)`. Native opens `/tx` and sends "start" right away, then calls `requestBeginTransmitting(channelUUID:)`. Mic capture (an `AVAudioEngine` input tap) begins **only after** `channelManager(_:didActivate:)`. On release, it calls `stopTransmitting`, sends "end" and closes. No custom mic on/off sounds, because the system plays them.
- **Receive.** In `incomingPushResult(channelManager:channelUUID:pushPayload:)`, start the `/rx/:msgId` WebSocket connection on a background queue (frames fill the jitter buffer while the OS is still activating audio), then immediately return `.activeRemoteParticipant(PTParticipant(name: senderName, image: nil))`. If the local user is transmitting, call `stopTransmitting` first. On `didActivate`, start an `AVAudioPlayerNode` and drain the buffer (target ~150 ms of pre-roll). On "end" plus the buffer drained, call `setActiveRemoteParticipant(nil, …)` so the system releases audio. Don't touch `AVAudioSession` activation ourselves.
- **APNs.** Headers `apns-push-type: pushtotalk`, `apns-topic: <bundleId>.voip-ptt`, `apns-priority: 10`, `apns-expiration: 0`. The payload holds `{msgId, from, senderName, relayUrl, serverSentAt}`. Token-based auth (.p8). Sandbox host for dev builds.
- **Config plugin.** Entitlements `com.apple.developer.push-to-talk: true` and `aps-environment`. `UIBackgroundModes`: `push-to-talk` and `audio` (verify the exact raw value for the PTT mode at build time). `NSMicrophoneUsageDescription`.
- **Persistent native log.** Marks and errors also go to a file in the app container, because during a cold wake there may be no JS or debugger attached.

### 6.3 Android — `expo-walkie-service`

**Deviation from the brief, flagged:** the brief asks for a persistent foreground service that keeps the connection open all the time. That is possible, but (a) Play policy expects a `mediaPlayback` service to actually be playing media, (b) an always-open socket costs battery, and (c) it's only needed if FCM wakes are too slow. Proposed design: event-driven by default, warm mode as an experiment.

- **Default (cold path).** A high-priority FCM **data** message makes our `FirebaseMessagingService.onMessageReceived` start a `mediaPlayback` foreground service. Starting a foreground service from the background is allowed when handling a high-priority FCM message. The service shows its notification ("Mia is talking…"), connects `/rx/:msgId`, plays through `AudioTrack` with a jitter buffer, then stops itself on "end".
- **Warm mode (experiment).** While on, the service stays in the foreground with a persistent notification and an open control WebSocket. The relay sends "start" directly over it, skipping FCM. The spike measures cold vs. warm latency, and that data decides whether warm mode ships.
- **Transmit.** Capture happens while the app is in the foreground (the user is holding the button), via `AudioRecord`. A `microphone`-type foreground service is started at press so capture survives the screen locking mid-message. Android 14+ forbids starting a microphone foreground service from the background, which is fine here.
- **Battery optimization helper.** `isIgnoringBatteryOptimizations()` plus deep links to `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` / app settings, plus an OEM hint (Samsung/Xiaomi/etc. autostart pages) where detectable.
- **Config plugin.** Permissions `INTERNET`, `RECORD_AUDIO`, `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `FOREGROUND_SERVICE_MICROPHONE`, `WAKE_LOCK`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`. The service is declared with `foregroundServiceType="mediaPlayback|microphone"`, plus the FCM service and `google-services.json`.
- **No `expo-notifications` in milestone 1.** Its own FCM service would compete with ours for `onMessageReceived`. How the two coexist is decided in milestone 3.

### 6.4 Shared TypeScript API (both modules, typed events)

```ts
register(cfg: { relayUrl: string; deviceId: string; secret: string }): Promise<void>
joinChannel(name: string): Promise<void>        // iOS: PT channel; Android: no-op / starts warm mode if enabled
leaveChannel(): Promise<void>
startTransmitting(to: string): Promise<{ msgId: string }>
stopTransmitting(): Promise<void>
setWarmMode(on: boolean): Promise<void>         // Android only
getBatteryOptimizationStatus(): Promise<'exempt' | 'optimized' | 'unknown'>   // Android only
openBatteryOptimizationSettings(): Promise<void>                              // Android only
// events
onPushToken({ token, platform })
onChannelJoined / onChannelLeft({ reason })
onAudioActivated / onAudioDeactivated()
onIncomingTransmission({ msgId, from, senderName })
onTransmissionEnded({ msgId })
onLatencyMarks({ msgId, marks: Record<Mark, number> })
onError({ code, message })
```

## 7. Latency measurement

Marks, each recorded as a wall-clock timestamp adjusted to relay time. Each device estimates its clock offset with an NTP-style ping over the WebSocket, five samples, keeping the lowest-RTT one.

| Mark | Where |
|---|---|
| `T0 press` | sender, button down |
| `Tmic` | sender, mic is actually live (iOS `didActivate`, Android `AudioRecord` started) |
| `T1 relayStart` | relay receives "start" |
| `T2 pushSent` | relay gets the APNs/FCM HTTP response |
| `T3 woken` | receiver native push handler entered |
| `T4 rxConnected` | receiver `/rx` WebSocket open |
| `T5 audioActive` | iOS `didActivate` / Android `AudioTrack` playing |
| `T6 firstAudioOut` | first non-silent frame rendered on receiver |

The receiver POSTs its marks to `/metrics` after playback (iOS wraps this in `beginBackgroundTask`). The relay prints one line per message: total `T6−T0` plus each segment. Reported **per state**: receiver app foreground / backgrounded / killed+locked, and on Android cold vs. warm.

**Talk cue (builder's call, 2026-11-30).** iOS forbids recording before `didActivate`, so users talk *after the cue*, not at the instant of the press. On iOS the cue is the system's own transmit chirp (we must not add our own sound). On Android it's a haptic tick plus a visual "live" state on the button, fired at `Tmic`. `Tmic − T0` is reported as the sender-side wait.

**"No lost words" check:** the sender waits for the cue, then speaks a counted phrase ("one, two, three…"). The receiver logs whether frame `seq 0` was played, and the tester confirms by ear that "one" was heard. Pass = "one" heard in every trial.

**Pass bar (builder's call, adjustable at review):**
- 20 trials per receiver state (foreground / backgrounded / killed+locked; Android also cold vs. warm) with the Pixel as receiver. ≥ 19/20 delivered, "one" always heard.
- In M1b: the same on the iPhone pair, plus 5 smoke trials per state for each cross-platform direction.
- One "pocket test": the Pixel locked and idle ≥ 60 min (Doze), then a single message.
- Wi-Fi for the main runs, plus 5 trials with the Pixel on cellular.
- A relay-side **inject script** (`server/scripts/inject.ts`, plays a WAV as a fake sender) may stand in for the sender in receiver-side trials. Sender-side behavior (cue, `Tmic`) is tested by a person.
- Pass is judged on **PCM**. Opus is a stretch step inside M1: after switching, re-run 5 trials per state to confirm no regression. It is not a gate.
- "Delivered" means audible with the ringer on silent/vibrate (walkie-talkie semantics: the door, not the ringer switch, controls auto-play). DND/Focus is out of scope until doors exist in M3, so test with DND off. Android plays with `USAGE_MEDIA` + `CONTENT_TYPE_SPEECH` (loudspeaker routing; the ringer switch does not mute media).

The latency numbers get reported, and you judge acceptability at the review gate.

## 8. Known platform limits (not possible as specified)

- **Android "Force stop"** (Settings → Force stop) blocks all FCM delivery until the user opens the app again. That's an OS rule with no workaround. "Killed" in Android tests means swiped from recents. Some OEMs (notably Xiaomi, some Samsung modes) treat swiping away like a force stop unless the app is exempted. The battery helper exists for that.
- **iOS:** the user must open the app and join the channel once after install or reboot-style teardown. Leaving the channel (including from the system UI) stops pushes until they rejoin.
- **iOS system PTT UI:** the lock screen / Dynamic Island shows our channel with a talk button. Talking from there needs a target friend. Product decision deferred to milestone 3 (see §10).
- **"Muffled" door** (auto-play only with headphones): the server can't know headphone state. The receiving device decides, at push time, by checking the audio route. Feasibility on iOS before audio activation is checked in milestone 3.

## 9. Milestones 2–5 (carried forward, re-scoped)

- **M2** (shrunk): iOS ↔ Android test matrix hardening, battery-helper polish, OEM notes. Folded into M1b where possible.
- **M3:** Supabase auth (phone or magic link), friends, door status + realtime presence, server-side delivery decision, relay verifies Supabase JWT, push-library coexistence on Android.
- **M4:** persist relay buffers as voice notes in Storage, `transcribe(audioUrl) -> text` stub behind an interface, inbox view.
- **M5:** orbs (Skia + Reanimated), amplitude-reactive animation, hold-to-talk on orb, sound IDs, color themes, haptics.

## 10. Left open / decided later

- Product: what the iOS system PTT talk button does (last person you talked to? disabled?). Group "frequencies" in v0 or later. Decided at the start of M3 / M5.
- Builder calls: repo layout details, jitter buffer tuning, reconnect/backoff policy, log format, Opus bitrate, test script for sending pushes by hand.

## 11. Manual setup you need to do

**For the Android PoC (now):**
1. **Firebase project** with an Android app registered as `com.jonathanbangert.talkie`. Download `google-services.json`, and create a service-account JSON key for the FCM HTTP v1 API (Project settings → Service accounts). Put both in the repo's git-ignored `secrets/` folder.
2. **Pixel 8 Pro:** turn on Developer options and USB debugging, and plug it in (adb is already installed here).
3. **Relay reachable from the phone.** ngrok is already installed: run `ngrok config add-authtoken …` once if you haven't. The phone on the same Wi-Fi as this machine also works for the first runs.
4. **On this machine:** JDK 21 is already installed (used via `JAVA_HOME`), plus an emulator AVD with a Google Play image (I can create it with the SDK tools already installed).

**Later (M1b, iOS):** an APNs auth key (.p8) with Key ID and Team ID; a real bundle ID with the Push to Talk + Push Notifications capabilities (no special Apple approval needed); `eas login` and `eas device:create` for 2 iPhones with Developer Mode on; `libimobiledevice` for logs. **Later (M3):** a Supabase project. LiveKit is not needed.
