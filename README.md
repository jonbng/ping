# Ping

Voice-first walkie-talkie messaging. Design: [docs/superpowers/specs/2026-12-05-talkie-v0-design.md](docs/superpowers/specs/2026-12-05-talkie-v0-design.md).

```
server/   Relay. Production is the Cloudflare Worker in server/workers. server/src is the shared core.
mobile/   Expo app (SDK 58) + local native module mobile/modules/expo-walkie-service (Android, Kotlin)
website/  Next.js 16 one-pager: logo, name, tagline
```

## Milestone 1a: Android PoC

Goal: a message plays on a locked Pixel whose app was swiped away, from the first word, with measured latency.

### One-time setup

1. **Firebase** (needed for cold wakes; warm mode works without it):
   - Create a Firebase project and add an Android app with package `com.jonathanbangert.ping`.
   - Download `google-services.json` to `secrets/google-services.json`.
   - Project settings → Service accounts → *Generate new private key*, saved as `secrets/fcm-service-account.json`.
   - Then add `"googleServicesFile": "../secrets/google-services.json"` under `expo.android` in `mobile/app.json` and rebuild (below).
   `secrets/` is git-ignored.
2. **JDK 21 for Gradle**: `export JAVA_HOME=/home/linuxbrew/.linuxbrew/opt/openjdk@21/libexec` (your default `java` is 25).
3. **Pixel 8 Pro**: Developer options → USB debugging on, plug in, accept the prompt (`adb devices` shows it).
4. **Relay secret**: `secrets/relay-secret` holds the shared secret (create one with `openssl rand -hex 16 > secrets/relay-secret`; never use a guessable value like `dev` on the public relay). The app reads it at bundle time from `mobile/.env.local` (git-ignored):
   `printf 'EXPO_PUBLIC_PING_SECRET=%s\n' "$(cat secrets/relay-secret)" > mobile/.env.local`

### The relay (Cloudflare Workers)

The app talks to `wss://api.joinping.dk`. Production is the Worker in `server/workers` (Durable Objects, D1, R2). `server/src` is the shared core. `bun src/index.ts` runs that core on your machine and is not what production deploys.

```bash
cd server && bun install && bun test && bun run test:workers
```

Pushing to `main` with changes under `server/` deploys the Worker ([.github/workflows/deploy-workers.yml](.github/workflows/deploy-workers.yml)): unit tests, the Workers suite, then `wrangler deploy`. It can also be run by hand from the Actions tab. The workflow uses the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets.

Manual deploy (from `server/`):

```bash
cd workers && npx wrangler deploy
```

Logs:

```bash
cd server/workers && npx wrangler tail
```

The relay logs one `[latency]` line per message once both sides have reported. Batches land in the `ping-relay` R2 bucket under `telemetry/metrics/`.

For a local relay instead, run `cd server && PING_SECRET=dev bun src/index.ts` and change `RELAY_URL` and `EXPO_PUBLIC_PING_SECRET` to match.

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

1. The relay URL and secret are fixed (`RELAY_URL` in `mobile/src/app/index.tsx`, secret from `mobile/.env.local`). If the secret is missing, the screen shows a red warning.
2. Pick **I am** (Pixel = B, emulator = A), tap **Register**, and allow the mic and notification permissions.
3. **Hold to talk**: the button turns yellow ("Wait…"), then green with a buzz ("Talk!") once the mic is live. Talk after the buzz.
4. **Warm mode** keeps a socket open (persistent notification) instead of relying on FCM.
5. **Exempt** opens the battery-optimization prompt.

A fake sender plays `scripts/count.wav` ("one, two, three…") in real time (from `server/`):

```bash
bun run inject --code <friend code> --relay wss://api.joinping.dk --secret "$(cat ../secrets/relay-secret)"
```

### Trial protocol (spec §7)

For each receiver state, run 20 trials with the Pixel as **B**. The bench script runs them and prints median / p90 / max per segment (from `server/`):

```bash
bun run bench --to B --relay wss://api.joinping.dk --secret "$(cat ../secrets/relay-secret)"
```

Add `--summary-only --n 10` to summarize the last 10 messages instead, for example manual sends from the Pixel.
 Pass = at least 19 of 20 heard, and "one" heard every time.

| State | How |
|---|---|
| Foreground | app open on screen |
| Backgrounded | press Home |
| Killed + locked | swipe Ping away in Recents, lock the screen. **Not** Settings → Force stop: that blocks FCM until you reopen the app (OS rule). |
| Warm vs cold | repeat with warm mode on and off |
| Pocket test | lock the Pixel and leave it ≥ 60 min (Doze), then send one message |
| Cellular | 5 trials with Wi-Fi off |
| Notifications denied | optional: deny notifications and repeat the killed + locked case. With no visible notification, FCM may deliver high-priority messages at normal priority; check `adb logcat -s Walkie` for `priority=` on the `[fcm] wake` line |

Where the results are:
- the relay's `[latency]` lines and `server/.data/metrics.jsonl`
- `adb logcat -s Walkie`
- the on-device log, which survives cold wakes: `adb shell run-as com.jonathanbangert.ping cat files/walkie.log`

How to read a latency line: `total` is press → first audio written on the receiver. The segments are press→relay, relay→push, push→woken, woken→rx (socket open), rx→audio, and audio→firstOut. `senderMicWait` is press → mic live, which is when the talk cue fires. `seq0 played` means playback started at the very first frame.

### Release build for friends

1. Create the keystore once (you choose the passwords; never commit them):

   ```bash
   keytool -genkeypair -v -keystore secrets/release.keystore -alias ping -keyalg RSA -keysize 2048 -validity 10000
   ```

2. Write `secrets/release.properties` (`storeFile` is relative to `secrets/`):

   ```properties
   storeFile=release.keystore
   storePassword=<your store password>
   keyAlias=ping
   keyPassword=<your key password>
   ```

3. Back up `secrets/release.keystore` and `secrets/release.properties` outside the repo (`secrets/` is git-ignored). Lose the keystore and nobody can update the app.
4. Build. The config plugin `mobile/plugins/withReleaseSigning.js` makes Gradle read `release.properties` at build time. Without that file the release is debug-signed and Gradle prints a warning.

   ```bash
   export JAVA_HOME=/home/linuxbrew/.linuxbrew/opt/openjdk@21/libexec
   cd mobile && npx expo prebuild --platform android --clean && cd android && ./gradlew :app:assembleRelease
   ```

   The APK is `mobile/android/app/build/outputs/apk/release/app-release.apk`. Check the signature with `apksigner verify --print-certs`.
5. **Update by installing over the old app, never uninstall first.** Reinstalling wipes the app's data and the identity with it: it becomes a new person.

### Relay env

Worker secrets, set from `server/workers` with `npx wrangler secret put <NAME>`:

- `ELEVENLABS_API_KEY`. Transcripts stream in while people talk (`scribe_v3_live`, a realtime transcription session per message or utterance; the relay feeds it the 16 kHz PCM as-is). Also `OPENAI_API_KEY`: when the audio ends, `gpt-transcribe` re-transcribes the whole recording and that text is saved (the streamed text if it fails or the key is missing); it also transcribes when a stream fails. Without either key, messages show "no transcript". Both passes get the speakers' and their friends' names as hints. `TRANSCRIBE_LANGUAGES` (default `da,en`, a var in `wrangler.toml`) tunes them. The same `ELEVENLABS_API_KEY` also enables **message dubbing** (the translation feature): a recipient who turned it on can have a voice message dubbed into their language (`POST /messages/:id/translation?language=`, ElevenLabs `dubbing_v2` per language, opt-in only).
- `DEEPINFRA_API_KEY` (model `deepseek-ai/DeepSeek-V4.1-Flash-1017`, override with the `DEEPINFRA_SUMMARY_MODEL` secret) for summaries of live talks of 2 minutes or more ([live talk design](docs/superpowers/specs/2026-12-05-live-talk-design.md)). Without it, long live talks show their transcript instead.
- `PING_SECRET` and `FCM_SERVICE_ACCOUNT` (the Firebase service-account JSON).
- Merging `server/` changes to `main` deploys the Worker.

### Known limits

- Force stop blocks FCM delivery until the app is opened again.
- Debug builds: `expo-build-properties` `android.networkInspector` is set to `false` in `app.json`. The Expo network inspector delayed every WebSocket upgrade by about 1 s.
- `firstAudioOut` is when the first frame is written to `AudioTrack`, so real output is about 20–40 ms later.
- Audio is uncompressed PCM16 at 16 kHz (about 32 KB/s). Opus is a stretch goal.

### Translation controls (iOS and Android)

Both apps use `mobile/src/space/MeCard.tsx`. Open your own profile → **translation**,
choose your native language, and enable **translate messages** (off by default).
Incoming voice is translated phrase by phrase on the Bun relay, including live calls
and automatic message playback. Scribe transcribes speech, DeepInfra translates it,
and ElevenLabs Flash speaks it at 16 kHz. This works through the normal Creator APIs,
with a delay while each phrase is processed and a synthetic voice. Recorded replays
use ElevenLabs dubbing, which can take minutes. Your own recordings stay in the
original language. Turning it off stops future phrase generation; it cannot cancel
a dubbing project already submitted to ElevenLabs.

The Bun relay reads `ELEVENLABS_API_KEY` from its server environment. The Cloudflare
relay uses the same name as a Worker secret (`wrangler secret put ELEVENLABS_API_KEY`
from `server/workers`). Enable Dubbing access on the key. Both backends deduplicate
jobs per message/language. The authenticated status response returns a temporary
signed audio URL; playback sends no Ping credentials to that URL. App bundles and
the backend must both be updated to use this feature.

Spoken translation additionally requires `DEEPINFRA_API_KEY` and an ElevenLabs key
with Speech to Text and Text to Speech permissions. `ELEVENLABS_TRANSLATION_VOICE_ID`
optionally selects the output voice (default George); `DEEPINFRA_TRANSLATION_MODEL`
optionally selects the text translation model. Settings are persisted on the Bun
relay through authenticated `PUT /me/translation`, so the switch controls incoming
voice rather than just local replay. A missing voice backend returns 503 and the app
keeps the previous setting. The Workers backend supports recorded dubbing and live audio; spoken translation
runs on the Bun relay.
