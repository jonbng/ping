# Talkie

Voice-first walkie-talkie messaging. Design: [docs/superpowers/specs/2026-11-30-talkie-v0-design.md](docs/superpowers/specs/2026-11-30-talkie-v0-design.md).

```
server/   Bun relay: buffers each message from the button press, queues per receiver, wakes via FCM or warm socket
mobile/   Expo app (SDK 58) + local native module mobile/modules/expo-walkie-service (Android, Kotlin)
```

## Milestone 1a: Android PoC

Goal: a message plays on a locked Pixel whose app was swiped away, from the first word, with measured latency.

### One-time setup

1. **Firebase** (needed for cold wakes; warm mode works without it):
   - Create a Firebase project and add an Android app with package `com.jonathanbangert.talkie`.
   - Download `google-services.json` to `secrets/google-services.json`.
   - Project settings → Service accounts → *Generate new private key*, saved as `secrets/fcm-service-account.json`.
   - Then add `"googleServicesFile": "../secrets/google-services.json"` under `expo.android` in `mobile/app.json` and rebuild (below).
   `secrets/` is git-ignored.
2. **JDK 21 for Gradle**: `export JAVA_HOME=/home/linuxbrew/.linuxbrew/opt/openjdk@21/libexec` (your default `java` is 25).
3. **Pixel 8 Pro**: Developer options → USB debugging on, plug in, accept the prompt (`adb devices` shows it).
4. **ngrok** (so the phone can reach the relay from anywhere): `ngrok config add-authtoken <token>` once.

### Run the relay

```bash
cd server && bun install && bun test
```

```bash
cd server && TALKIE_SECRET=dev PUBLIC_RELAY_URL=wss://<your-ngrok-host> bun src/index.ts
```

```bash
ngrok http 8787
```

The relay logs one `[latency]` line per message once both sides have reported. Every result is appended to `server/.data/metrics.jsonl`.

### Build and install the app

```bash
cd mobile && npm install && npx expo prebuild --platform android --clean
```

```bash
cd mobile/android && ./gradlew :app:assembleDebug && adb install -r app/build/outputs/apk/debug/app-debug.apk
```

```bash
cd mobile && npx expo start --dev-client
```

Debug builds load JS from Metro. Over USB, run `adb reverse tcp:8081 tcp:8081` first. Native code runs without Metro, so cold wakes don't need it.

Kotlin unit tests:

```bash
cd mobile/android && ./gradlew :expo-walkie-service:testDebugUnitTest
```

### The test screen

1. Enter the relay URL: `wss://<ngrok-host>` on the Pixel over the internet, or `ws://localhost:8787` after `adb reverse tcp:8787 tcp:8787` (emulator, or Pixel on USB). Avoid `10.0.2.2` on the emulator: its NAT adds 0.5–1 s to every new connection.
2. Pick **I am** (Pixel = B, emulator = A), tap **Register**, and allow the mic and notification permissions.
3. **Hold to talk**: the button turns yellow ("Wait…"), then green with a buzz ("Talk!") once the mic is live. Talk after the buzz.
4. **Warm mode** keeps a socket open (persistent notification) instead of relying on FCM.
5. **Exempt** opens the battery-optimization prompt.

A fake sender, `bun run inject --to B` (from `server/`), plays `scripts/count.wav` ("one, two, three…") in real time. Pass `--relay wss://<ngrok-host>` to target a remote relay.

### Trial protocol (spec §7)

For each receiver state, run 20 trials with the Pixel as **B**. Pass = at least 19 of 20 heard, and "one" heard every time.

| State | How |
|---|---|
| Foreground | app open on screen |
| Backgrounded | press Home |
| Killed + locked | swipe Talkie away in Recents, lock the screen. **Not** Settings → Force stop: that blocks FCM until you reopen the app (OS rule). |
| Warm vs cold | repeat with warm mode on and off |
| Pocket test | lock the Pixel and leave it ≥ 60 min (Doze), then send one message |
| Cellular | 5 trials with Wi-Fi off |

Where the results are:
- the relay's `[latency]` lines and `server/.data/metrics.jsonl`
- `adb logcat -s Walkie`
- the on-device log, which survives cold wakes: `adb shell run-as com.jonathanbangert.talkie cat files/walkie.log`

How to read a latency line: `total` is press → first audio written on the receiver. The segments are press→relay, relay→push, push→woken, woken→rx (socket open), rx→audio, and audio→firstOut. `senderMicWait` is press → mic live, which is when the talk cue fires. `seq0 played` means playback started at the very first frame.

### Known limits

- Force stop blocks FCM delivery until the app is opened again.
- Debug builds: `expo-build-properties` `android.networkInspector` is set to `false` in `app.json`. The Expo network inspector delayed every WebSocket upgrade by about 1 s.
- `firstAudioOut` is when the first frame is written to `AudioTrack`, so real output is about 20–40 ms later.
- Audio is uncompressed PCM16 at 16 kHz (about 32 KB/s). Opus is a stretch goal.
