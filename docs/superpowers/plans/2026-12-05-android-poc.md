# Talkie Android PoC Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that a message sent by an emulator (or the inject script) plays on a locked Pixel 8 Pro whose app was swiped away, starting from the first word, and measure the latency.

**Architecture:** A Bun/TypeScript relay buffers each message's audio from the moment "start" arrives, queues delivery per receiver, and wakes the receiver with a high-priority FCM data message, or over an open control socket in warm mode. A local Expo module (`expo-walkie-service`, Kotlin) does all capture, network, playback and push handling natively, so the cold-wake path never needs JS. A one-screen Expo app drives it.

**Tech Stack:** Bun 1.4 (server, `bun test`), `jose` (FCM service-account JWT), Expo SDK 58 + Expo Router + `expo-dev-client` + `expo-build-properties`, Expo Modules API (Kotlin), OkHttp WebSocket, `AudioRecord`/`AudioTrack`, Firebase Messaging, JUnit 4 for pure-Kotlin tests.

**Spec:** `docs/superpowers/specs/2026-12-05-talkie-v0-design.md` (§5 architecture + protocol, §6.1, §6.3, §6.4, §7, §8)

## Global Constraints

- Android package: `com.jonathanbangert.talkie`. minSdk 26, target latest. Local builds with `JAVA_HOME=/usr/lib/jvm/java-21-openjdk`.
- Codec for the PoC: `pcm16/16000` mono, 20 ms frames (320 samples = 640 bytes). Opus is a stretch step, not in this plan.
- Binary frame layout: `[u32 BE seq][u32 BE captureOffsetMs][payload]`. Control messages are JSON text frames.
- Wake push is sent on "start", before any audio. Replay starts from seq 0.
- Overlap = queue: FIFO per receiver; the next push only after `/played` or 5 s after "end"; hold while the receiver has an open `/tx`.
- `/rx/:msgId` for an unknown msgId waits up to 5 s for "start". Buffers live 10 min after "end".
- Auth: shared secret, `x-talkie-secret` header or `?secret=` query (WS). Devices identified by a free-form `deviceId` string.
- FCM: HTTP v1, data-only message, `android.priority: "HIGH"`, `ttl: "60s"`. Data keys: `msgId, from, senderName, relayUrl, serverSentAt`.
- Foreground service types: `mediaPlayback` for receive and warm mode, `microphone` for transmit (started only while the app is visible).
- Playback: `AudioTrack` with `USAGE_MEDIA` + `CONTENT_TYPE_SPEECH`, about 150 ms pre-roll.
- Never add `expo-notifications` (it competes for `onMessageReceived`).
- Secrets live in `secrets/` (git-ignored): `google-services.json`, `fcm-service-account.json`.
- Native code minimal and commented. The JS-facing API is typed TypeScript with typed events (spec §6.4).

## Review Focus

1. **Cold wake with no JS:** the FCM service runs in a fresh process where JS never booted. Relay URL, deviceId and secret must come from SharedPreferences. Covered by the Task 9 `PrefsTest` and the Task 11 manual "killed" run.
2. **Sender drops mid-message** (socket closes without "end"): the relay must treat the close as "end" with `truncated: true`, or the receiver's queue stalls. Test in Task 3.
3. **Push lost or receiver never connects:** the queue must advance after 30 s with no `/rx` connect, so later messages aren't stuck forever. Test in Task 3.
4. **`/rx` connects before "start"** (warm mode makes this a real race): it waits up to 5 s, then closes with `{"type":"error","code":"unknown_msg"}`. Test in Task 2.
5. **Mic permission denied, or notifications denied on Android 13+:** `startTransmitting` rejects with code `E_NO_MIC_PERMISSION`. Receive still works without the notification permission (the foreground service runs with its notification hidden). Covered by the Task 10 manual check.

---

## File structure

```
server/
  package.json, tsconfig.json
  src/protocol.ts       frame codec + control message types
  src/messageStore.ts   per-message buffer, replay + live fan-out, wait-for-start, retention
  src/deliveryQueue.ts  per-receiver FIFO + idle/ack/timeout rules
  src/push/fcm.ts       FCM HTTP v1 sender (jose JWT, cached access token)
  src/push/router.ts    choose control socket (warm) vs FCM
  src/registry.ts       deviceId -> {platform, token}, persisted to server/.data/registry.json
  src/metrics.ts        breakdown computation + log line
  src/server.ts         Bun.serve: HTTP routes + WS routes, wiring
  src/index.ts          env config + start
  scripts/inject.ts     fake sender streaming a WAV
  test/*.test.ts
mobile/                 Expo app (Expo Router)
  app/index.tsx         spike screen
  app.json
  modules/expo-walkie-service/
    expo-module.config.json, package.json
    src/index.ts, src/types.ts           typed JS API + events
    android/build.gradle
    android/src/main/AndroidManifest.xml permissions + services (merged into the app; no config plugin needed for these)
    android/src/main/java/expo/modules/walkieservice/
      WalkieModule.kt     Expo module: functions + events
      FrameCodec.kt       mirrors server/src/protocol.ts
      JitterBuffer.kt     pre-roll + ordered drain
      Prefs.kt            persisted config
      Marks.kt            monotonic marks + file log
      RelayClient.kt      OkHttp TX/RX/control sockets
      Capture.kt          AudioRecord 20 ms frames
      Player.kt           AudioTrack fed from JitterBuffer
      WalkieService.kt    foreground service: rx / tx / warm
      WalkieFcmService.kt FirebaseMessagingService
      BatteryOptimization.kt
    android/src/test/java/expo/modules/walkieservice/*Test.kt
README.md               PoC build + test guide
```

---

### Task 1: Server scaffold + protocol codec

**Files:** Create `server/package.json`, `server/tsconfig.json`, `server/src/protocol.ts`, `server/test/protocol.test.ts`

**Interfaces — Produces:**
```ts
export const FRAME_HEADER_BYTES = 8;
export type Codec = "pcm16/16000" | "opus/48000";
export interface AudioFrame { seq: number; captureOffsetMs: number; payload: Uint8Array }
export function encodeFrame(f: AudioFrame): Uint8Array
export function decodeFrame(buf: Uint8Array): AudioFrame          // throws on < 8 bytes
export type TxControl =
  | { type: "start"; msgId: string; from: string; to: string; codec: Codec; clientPressAt: number; senderName?: string }
  | { type: "end" }
  | { type: "ping"; t: number };
export type ServerControl =
  | { type: "end"; truncated?: boolean }
  | { type: "pong"; t: number; serverTime: number }
  | { type: "incoming"; msgId: string; from: string; senderName: string; serverSentAt: number }   // warm mode
  | { type: "error"; code: "unknown_msg" | "bad_auth" | "bad_request"; message?: string };
export function parseControl(text: string): TxControl                // throws on invalid
```

- [ ] **Step 1:** `bun init` in `server/`, add `jose`. Write `protocol.test.ts`: `encodeFrame`→`decodeFrame` round-trips `{seq: 0xFFFFFFFE, captureOffsetMs: 1234, payload: 640 bytes}`; byte 0..3 of the encoding are big-endian seq; `decodeFrame(new Uint8Array(7))` throws; `parseControl('{"type":"start"}')` throws (missing fields); a valid start parses.
- [ ] **Step 2:** `cd server && bun test` → FAIL (module missing).
- [ ] **Step 3:** Implement with `DataView`.
- [ ] **Step 4:** `bun test` → PASS.
- [ ] **Step 5:** Commit `feat(server): relay protocol codec`.

### Task 2: MessageStore

**Files:** Create `server/src/messageStore.ts`, `server/test/messageStore.test.ts`

**Interfaces — Produces:**
```ts
export interface StoredMessage { msgId: string; from: string; to: string; senderName: string; codec: Codec;
  startedAt: number; endedAt?: number; truncated?: boolean; frames: Uint8Array[] /* encoded */ }
export interface Subscriber { onFrame(encoded: Uint8Array): void; onEnd(truncated: boolean): void }
export class MessageStore {
  constructor(opts: { now?: () => number; retentionMs?: number /*600_000*/; waitForStartMs?: number /*5_000*/ })
  start(m: Omit<StoredMessage, "frames" | "endedAt" | "truncated">): StoredMessage   // throws on duplicate msgId
  append(msgId: string, encoded: Uint8Array): void
  end(msgId: string, truncated?: boolean): void
  get(msgId: string): StoredMessage | undefined
  subscribe(msgId: string, s: Subscriber): Promise<() => void>   // replays all frames, then live; rejects "unknown_msg" after waitForStartMs
  sweep(): void                                                // drops messages ended > retentionMs ago
}
```

- [ ] **Step 1:** Tests: a subscriber after 3 frames gets those 3 in order, then a 4th live, then `onEnd(false)`; a subscriber after `end` gets all frames and `onEnd` synchronously; `subscribe` on an unknown id resolves once `start` is called 2 s later (fake timers / short waitForStartMs); rejects with `unknown_msg` after `waitForStartMs`; `sweep` with an injected clock removes a message 600 001 ms after end and keeps one 599 999 ms after.
- [ ] **Step 2:** `bun test test/messageStore.test.ts` → FAIL.
- [ ] **Step 3:** Implement (Map of messages + Map of pending waiters).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(server): message buffer with replay`.

### Task 3: DeliveryQueue

**Files:** Create `server/src/deliveryQueue.ts`, `server/test/deliveryQueue.test.ts`

**Interfaces — Produces:**
```ts
export class DeliveryQueue {
  constructor(opts: { deliver: (receiverId: string, msgId: string) => void; now?: () => number;
    setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (h: unknown) => void;
    endAckFallbackMs?: number /*5_000*/; connectTimeoutMs?: number /*30_000*/ })
  enqueue(receiverId: string, msgId: string): void
  onRxConnected(receiverId: string, msgId: string): void
  onMessageEnded(msgId: string): void          // starts the 5 s fallback if it is the receiver's current message
  onPlayed(receiverId: string, msgId: string): void
  setTransmitting(deviceId: string, on: boolean): void
  current(receiverId: string): string | undefined
  pending(receiverId: string): string[]
}
```
Rule: deliver the head when the receiver has no current message and isn't transmitting. The current message clears on `onPlayed`, on the 5 s fallback after its end, or on 30 s with no `onRxConnected` (status "failed").

- [ ] **Step 1:** Tests (manual timer stub):
  - two enqueues to `B`: deliver is called once for m1, and once for m2 only after `onPlayed(B,m1)`;
  - with no ack, m2 is delivered after `onMessageEnded(m1)` + 5 000 ms;
  - `setTransmitting(B,true)` then enqueue → no deliver until `setTransmitting(B,false)`;
  - no `onRxConnected` within 30 000 ms → m1 dropped, m2 delivered (Review Focus 3);
  - a truncated end behaves like a normal end (Review Focus 2, server side covered in Task 5).
- [ ] **Step 2:** → FAIL. **Step 3:** Implement. **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(server): per-receiver delivery queue`.

### Task 4: Push: FCM sender + router + registry

**Files:** Create `server/src/push/fcm.ts`, `server/src/push/router.ts`, `server/src/registry.ts`, `server/test/push.test.ts`

**Interfaces — Produces:**
```ts
// registry.ts
export interface Registration { deviceId: string; platform: "android" | "ios"; token: string; updatedAt: number }
export class Registry { constructor(file?: string); upsert(r: Omit<Registration,"updatedAt">): void; get(id: string): Registration | undefined }
// fcm.ts
export interface WakePayload { msgId: string; from: string; senderName: string; relayUrl: string; serverSentAt: number }
export class FcmSender {
  constructor(opts: { serviceAccount: { client_email: string; private_key: string; project_id: string }; fetch?: typeof fetch; now?: () => number })
  send(token: string, p: WakePayload): Promise<{ ok: boolean; status: number; error?: string }>
}
// router.ts
export interface ControlChannel { send(msg: ServerControl): void }
export class PushRouter {
  constructor(opts: { registry: Registry; fcm?: FcmSender; relayUrl: string })
  attachControl(deviceId: string, ch: ControlChannel): () => void        // warm mode; returns detach
  wake(receiverId: string, m: StoredMessage): Promise<{ via: "control" | "fcm" | "none"; sentAt: number; status?: number }>
}
```
FCM: an RS256 JWT (scope `https://www.googleapis.com/auth/firebase.messaging`, aud `https://oauth2.googleapis.com/token`) exchanged for an access token, cached until 60 s before expiry. POST to `https://fcm.googleapis.com/v1/projects/{project_id}/messages:send` with the data values stringified.

- [ ] **Step 1:** Tests with a fake `fetch`: the first `send` hits the token endpoint and then the messages endpoint; a second `send` within the hour reuses the token; the body has `message.android.priority === "HIGH"`, `ttl === "60s"`, and every `data` value is a string. `PushRouter.wake` uses the control channel when attached (`via:"control"`, sends `{type:"incoming"...}`), uses FCM otherwise, and returns `via:"none"` for an unregistered device. Use a test RSA key generated in the test via `jose.generateKeyPair`.
- [ ] **Step 2:** → FAIL. **Step 3:** Implement. **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(server): FCM wake push and router`.

### Task 5: Metrics + server wiring

**Files:** Create `server/src/metrics.ts`, `server/src/server.ts`, `server/src/index.ts`, `server/test/metrics.test.ts`, `server/test/server.test.ts`

**Interfaces — Produces (HTTP/WS, all require the secret):**
- `POST /register {deviceId, platform, token}` → 204
- `WS /tx?deviceId=&secret=` (first text frame "start"; binary frames; "end"; socket close without "end" ⇒ `end(truncated=true)`). On "start": `store.start`, `queue.enqueue(to,msgId)`, `queue.setTransmitting(from,true)`. Replies to `ping` with `pong`.
- `WS /rx/:msgId?deviceId=&secret=` → `queue.onRxConnected`, replay + live via `store.subscribe`, then `{"type":"end"}` and close. Replies to `ping`.
- `WS /ctl?deviceId=&secret=` → `router.attachControl` (warm mode).
- `POST /played {deviceId,msgId}` → `queue.onPlayed`, 204
- `POST /metrics { msgId, role: "sender"|"receiver", rttMs, marks: Record<string, number> }` → 204. Device marks are **monotonic ms relative to the device's first mark** (sender: `press`, `startSent`, `mic`; receiver: `woken`, `rxConnected`, `audioActive`, `firstAudioOut`, `firstWordSeq0Played` (0/1)).
- `GET /health` → 200 `ok`
```ts
// metrics.ts
export interface ServerMarks { relayStart: number; pushSent: number; pushVia: string; rxAccepted?: number }
export interface Breakdown { pressToRelay: number; relayToPush: number; pushToWoken: number; wokenToRx: number;
  rxToAudioActive: number; audioActiveToFirstOut: number; total: number; senderMicWait: number; seq0Played: boolean }
export function computeBreakdown(s: ServerMarks, sender: DeviceReport, receiver: DeviceReport): Breakdown
export function formatLine(msgId: string, b: Breakdown, via: string): string
```
Anchoring (server clock):
- `T0 = relayStart − rttTx/2 − (startSent − press)`
- `T4 = rxAccepted`, `T3 = T4 + rttRx/2 − (rxConnected − woken)`
- `T5 = T3 + (audioActive − woken)`, `T6 = T3 + (firstAudioOut − woken)`
- `total = T6 − T0`, `senderMicWait = mic − press`

When both reports are in, log `formatLine` to stdout and append JSON to `server/.data/metrics.jsonl`. The inject script reports as sender with `press = startSent = mic = 0`.

- [ ] **Step 1:** `metrics.test.ts`: with relayStart=10 000, rttTx=40, startSent−press=5 ⇒ T0 = 9 975; rxAccepted=10 600, rttRx=60, rxConnected−woken=200 ⇒ T3 = 10 430; firstAudioOut−woken=450 ⇒ total = 905.
- [ ] **Step 2:** `server.test.ts` (real `Bun.serve` on port 0, fake push router): a tx client sends start + 3 frames + end; an rx client connecting afterwards gets 3 binary frames in seq order then `{"type":"end"}`. Wrong secret ⇒ WS closed with 4401 / HTTP 401. A tx socket closed without "end" ⇒ the rx client gets `{"type":"end","truncated":true}` (Review Focus 2). `/rx/unknown` ⇒ `unknown_msg` after `waitForStartMs` (set to 200 in the test).
- [ ] **Step 3:** → FAIL. **Step 4:** Implement; `index.ts` reads env `PORT` (default 8787), `TALKIE_SECRET`, `PUBLIC_RELAY_URL`, `FCM_SERVICE_ACCOUNT` (path, default `../secrets/fcm-service-account.json`; FCM disabled with a warning if missing). Run `store.sweep()` every 60 s.
- [ ] **Step 5:** `bun test` → all PASS; `TALKIE_SECRET=dev bun src/index.ts` and `curl localhost:8787/health` → `ok`.
- [ ] **Step 6:** Commit `feat(server): relay HTTP/WS server with metrics`.

### Task 6: Inject script

**Files:** Create `server/scripts/inject.ts`, `server/scripts/count.wav` (generated), `server/package.json` script `"inject"`

**Interfaces — Consumes:** `/tx` from Task 5. **Produces:** `bun run inject --to <deviceId> [--wav file] [--relay ws://...] [--secret ...] [--name Injector]`.

- [ ] **Step 1:** Implement: parse a WAV (must be PCM16 mono 16 kHz, else exit 1 with a clear message), connect `/tx`, measure RTT with one ping, send "start", stream 640-byte frames every 20 ms (real time), send "end", POST sender metrics (`press=startSent=mic=0`).
- [ ] **Step 2:** Generate `count.wav` (`espeak-ng -w` or `pico2wave` if available, else `ffmpeg` sine beeps per second, 5 s) and convert to 16 kHz mono via ffmpeg. Commit whichever tool worked and note it in the script header.
- [ ] **Step 3:** With the server running plus a small `bun -e` rx client, `bun run inject --to X` streams; the rx client receives about 250 frames and an end.
- [ ] **Step 4:** Commit `feat(server): inject script`.

### Task 7: Expo app scaffold + module skeleton + typed API

**Files:** Create `mobile/` via `npx create-expo-app@latest mobile --template default` (SDK 58); create `mobile/modules/expo-walkie-service/` via `npx create-expo-module@latest --local expo-walkie-service` (Android only: delete the generated ios/ and web pieces); modify `mobile/app.json`.

**Interfaces — Produces** (`modules/expo-walkie-service/src/types.ts` + `index.ts`). This is exactly spec §6.4 minus iOS-only items:
```ts
export type WalkieConfig = { relayUrl: string; deviceId: string; secret: string; displayName: string }
export function configure(cfg: WalkieConfig): Promise<void>     // persists to Prefs, fetches FCM token, POST /register
export function startTransmitting(to: string): Promise<{ msgId: string }>
export function stopTransmitting(): Promise<void>
export function setWarmMode(on: boolean): Promise<void>
export function getBatteryOptimizationStatus(): Promise<"exempt" | "optimized" | "unknown">
export function openBatteryOptimizationSettings(): Promise<void>
export type WalkieEvents = {
  onPushToken: (e: { token: string; platform: "android" }) => void
  onTalkCue: (e: { msgId: string }) => void                       // mic is live (Tmic)
  onIncomingTransmission: (e: { msgId: string; from: string; senderName: string }) => void
  onTransmissionEnded: (e: { msgId: string; truncated: boolean }) => void
  onLatencyMarks: (e: { msgId: string; role: "sender" | "receiver"; marks: Record<string, number> }) => void
  onError: (e: { code: string; message: string }) => void
}
export function addListener<K extends keyof WalkieEvents>(name: K, fn: WalkieEvents[K]): { remove(): void }
```
(`joinChannel`/`leaveChannel` are iOS-only and come with M1b.)

- [ ] **Step 1:** Scaffold the app and module. `app.json`: `android.package` = `com.jonathanbangert.talkie`, `android.googleServicesFile` = `../secrets/google-services.json`, plugins `expo-dev-client` and `["expo-build-properties", {"android": {"usesCleartextTraffic": true}}]` (local Wi-Fi relay during dev). Kotlin functions are stubs that reject with `E_NOT_IMPLEMENTED`.
- [ ] **Step 2:** `cd mobile && npx tsc --noEmit` → no errors.
- [ ] **Step 3:** Create an AVD with a Google Play image: `avdmanager create avd -n talkie_play -k "system-images;android-36;google_apis_playstore;x86_64"` (use whatever ABI is installed). Then `JAVA_HOME=/usr/lib/jvm/java-21-openjdk npx expo run:android` → builds and launches the default screen on the emulator. If `google-services.json` isn't there yet, temporarily drop `googleServicesFile` and note it.
- [ ] **Step 4:** Commit `feat(mobile): expo app + walkie module skeleton`.

### Task 8: Kotlin core: FrameCodec + JitterBuffer (JVM tests)

**Files:** Create `FrameCodec.kt`, `JitterBuffer.kt`, `android/src/test/.../FrameCodecTest.kt`, `JitterBufferTest.kt`; modify the module's `android/build.gradle` (`testImplementation "junit:junit:4.13.2"`).

**Interfaces — Produces:**
```kotlin
data class AudioFrame(val seq: Long, val captureOffsetMs: Long, val payload: ByteArray)
object FrameCodec { const val HEADER = 8; fun encode(f: AudioFrame): ByteArray; fun decode(b: ByteArray): AudioFrame }
class JitterBuffer(preRollMs: Int = 150, frameMs: Int = 20) {
  fun push(f: AudioFrame)               // thread-safe; duplicates dropped
  fun isPrimed(): Boolean               // true once preRoll worth buffered OR markEnded() called
  fun pop(): AudioFrame?                // next seq in order; null if not available
  fun markEnded()
  fun isDrained(): Boolean              // ended && empty
  val firstPlayedSeq: Long?             // for the seq-0 check
}
```

- [ ] **Step 1:** Tests:
  - FrameCodec round-trip, and the encoding of seq=1, offset=2 byte-matches the TS encoding (hardcode the hex from Task 1: `00000001 00000002 …`).
  - JitterBuffer: not primed at 7 frames, primed at 8 (150/20 rounded up); out-of-order pushes 2, 0, 1 pop as 0, 1, 2; a duplicate seq is ignored; a short message (3 frames) plus `markEnded()` is primed and drains; `firstPlayedSeq == 0`.
- [ ] **Step 2:** `cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest` → FAIL.
- [ ] **Step 3:** Implement. Gaps: if seq n is missing and n+1.. are buffered for more than 3 frames, skip n (log it).
- [ ] **Step 4:** → PASS. **Step 5:** Commit `feat(android): frame codec + jitter buffer`.

### Task 9: Kotlin I/O: Prefs, Marks, RelayClient, Capture, Player

**Files:** Create `Prefs.kt`, `Marks.kt`, `RelayClient.kt`, `Capture.kt`, `Player.kt`, `PrefsTest.kt`, `MarksTest.kt`; modify the module's `build.gradle` (`com.squareup.okhttp3:okhttp`, `com.google.firebase:firebase-messaging` via BoM).

**Interfaces — Produces:**
```kotlin
class Prefs(store: KeyValueStore) { var config: WalkieConfig?; var warmMode: Boolean
  companion object { fun of(ctx: Context): Prefs } }          // KeyValueStore wraps SharedPreferences; an in-memory impl for tests
data class WalkieConfig(val relayUrl: String, val deviceId: String, val secret: String, val displayName: String)
class Marks(val msgId: String, val role: String, clock: () -> Long = SystemClock::elapsedRealtime) {
  fun mark(name: String); fun toMap(): Map<String, Long>        // relative to first mark
}
object WalkieLog { fun init(ctx: Context); fun i(tag: String, msg: String) }   // logcat + filesDir/walkie.log (rotate at 1 MB)
class RelayClient(cfg: WalkieConfig, http: OkHttpClient = shared) {
  fun openTx(start: JSONObject, listener: TxListener): TxSocket          // TxSocket.sendFrame(AudioFrame), end(), rttMs
  fun openRx(msgId: String, listener: RxListener): Closeable             // RxListener.onFrame(AudioFrame), onEnd(truncated), onError(code)
  fun openControl(listener: (JSONObject) -> Unit): Closeable             // warm mode, auto-reconnect with backoff 1s..30s
  fun post(path: String, body: JSONObject)                               // /register, /played, /metrics (async, logged)
}
class Capture(onFrame: (AudioFrame) -> Unit, onLive: () -> Unit) { fun start(); fun stop() }   // AudioRecord 16k mono, 320-sample reads; onLive = Tmic
class Player(buffer: JitterBuffer, onFirstAudio: (seq: Long) -> Unit, onDrained: () -> Unit) { fun start(); fun stop() }
```
Each socket does one `ping` on open to record `rttMs`. Player: `AudioTrack` in MODE_STREAM, `USAGE_MEDIA`/`CONTENT_TYPE_SPEECH`, 16 kHz mono PCM16, on its own thread. It waits for `isPrimed`, writes silence on an underrun, and fires `onDrained` when `isDrained()`.

- [ ] **Step 1:** Tests:
  - `PrefsTest`: a config written through one `Prefs` instance is read by a new instance over the same store (a cold process sees it — Review Focus 1); a null config is returned when nothing was saved.
  - `MarksTest`: with a fake clock 100, 130, 350 → `{woken:0, rxConnected:30, firstAudioOut:250}`.
- [ ] **Step 2:** → FAIL. **Step 3:** Implement all five files. **Step 4:** Unit tests PASS and `npx expo run:android` still builds.
- [ ] **Step 5:** Commit `feat(android): relay client, capture, playback`.

### Task 10: Service, FCM, battery helper, module wiring

**Files:** Create `WalkieService.kt`, `WalkieFcmService.kt`, `BatteryOptimization.kt`; modify `AndroidManifest.xml`, `WalkieModule.kt`.

**Interfaces:**
- Consumes everything from Task 9.
- Produces the intents to `WalkieService`:
  - `ACTION_RX(msgId, from, senderName)`: start foreground (`mediaPlayback`, notification "{senderName} is talking…"), `Marks("woken")` → `openRx` → feed the JitterBuffer → `Player`. On drained: POST `/played` and `/metrics`, emit events, then `stopForeground`/`stopSelf` unless warm.
  - `ACTION_TX(to)`: foreground (`microphone`), `openTx` (start sent first), `Capture` → `onLive` emits `onTalkCue` and a haptic. `ACTION_TX_STOP`: stop capture, `end()`, POST sender `/metrics`.
  - `ACTION_WARM(on)`: when on, foreground (`mediaPlayback`) with a persistent "Talkie is listening" notification plus `openControl`; an `incoming` control message → the same path as `ACTION_RX`.
- Manifest: the permissions in spec §6.3; `<service android:name=".WalkieService" android:foregroundServiceType="mediaPlayback|microphone" android:exported="false"/>`; the FCM service with the `com.google.firebase.MESSAGING_EVENT` intent filter.
- `WalkieFcmService.onMessageReceived` → `ContextCompat.startForegroundService(ACTION_RX)` (allowed while handling a high-priority message). `onNewToken` → POST `/register` from Prefs (no JS).
- Module functions from Task 7 implemented. `startTransmitting` checks `RECORD_AUDIO` and rejects `E_NO_MIC_PERMISSION` (Review Focus 5). The app requests mic + notification permissions on the spike screen. Events go from the service to the module via a process-local listener; dropped if JS isn't running.
- Battery: `PowerManager.isIgnoringBatteryOptimizations` → status; open `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` with a `package:` URI, falling back to `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Build and run on the emulator. Manual checks: deny the mic → `onError E_NO_MIC_PERMISSION`, no crash; with notifications denied, a received message still plays.
- [ ] **Step 3:** Commit `feat(android): walkie foreground service + FCM wake`.

### Task 11: Spike screen + end-to-end runs + README

**Files:** Modify `mobile/app/index.tsx` (+ `mobile/app/_layout.tsx` if needed); create `README.md`.

Spike screen (spec §6.1, Android): deviceId picker (A/B/C/D), relay URL + secret inputs (stored in JS state and passed to `configure`), display name, Register button + token status, peer picker, a large hold-to-talk button (`onPressIn` → `startTransmitting`, `onPressOut` → `stopTransmitting`; turns green on `onTalkCue`), warm-mode switch, battery status + "Exempt" button, a scrolling event log, and the last latency marks.

- [ ] **Step 1:** Implement the screen. `npx tsc --noEmit` passes.
- [ ] **Step 2:** Emulator run: inject → emulator (A) in foreground. Audio is heard on the host and the relay logs a breakdown line.
- [ ] **Step 3:** Pixel run (USB; relay via `ngrok http 8787`, `PUBLIC_RELAY_URL=wss://…`): `npx expo run:android --device`. Register the Pixel as B. Inject → B with the app foreground, backgrounded, then swiped away + locked. Then emulator A holds the button → B. Then B → A. Then warm mode on vs off.
- [ ] **Step 4:** Write `README.md` "Milestone 1a: Android PoC": prerequisites (Firebase files, JDK 21, ngrok, USB debugging), server env + start, build/install, the trial protocol from spec §7 (states, counts, "one" check, pocket test, cellular), where results land (`server/.data/metrics.jsonl`, `adb logcat -s Walkie`, `adb shell run-as com.jonathanbangert.talkie cat files/walkie.log`), and known limits (Force stop blocks FCM).
- [ ] **Step 5:** Commit `feat: android PoC spike screen + README`.
- [ ] **Step 6:** Stop for review: report the measured breakdowns per state, anything that failed, and what's left for the full 20-trial runs, which you'll do on the Pixel.
