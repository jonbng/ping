# Talkie: friends, blobs and history (design)

Status: approved · 2026-12-05 · builds on [2026-12-05-talkie-v0-design.md](2026-12-05-talkie-v0-design.md) (the relay and the Android walkie service)

Prototype the look was agreed on: `.superpowers/brainstorm/18627-1796039738/content/clean-proto.html` (open it in a browser; it's interactive). When this doc and the prototype disagree, this doc wins.

## 1. Intent

Turn the Android PoC into something Jonathan's friends can actually use. You open it, type your name, make your own little blob, get a friend code, add friends by code, and talk to them by holding their blob. Every message is kept and transcribed, so you can scroll back, read what was said when you can't listen, and replay it.

It must not feel like a walkie-talkie or a messaging app. There are no pages and no chat list. Everything happens in one calm, continuous space where your friends sit as soft blobs, and moving around means things flowing into place, not screens sliding in.

**Who it's for (now):** a handful of Jonathan's friends, Android only, sideloaded. Not a public release.

## 2. Goals, non-goals, anti-goals

**Goals**
- First run takes under a minute: name → make your blob → you're in, with your friend code shown.
- Add a friend by typing their code. Friendship is instant and two-way.
- Hold a friend's blob to talk to them, from anywhere in the app.
- Every message is stored, transcribed and replayable, and readable as text when you can't play audio.
- Each person designs their own blob (color, eyes, shape), and that's how all their friends see them.
- The visual language of the prototype: flat, quiet, liquid, original.

**Non-goals (this round)**
- Sign-in, accounts that survive a reinstall, multiple devices per person. Reinstalling the app makes you a new person. That's accepted for now.
- iOS. iPhones can't receive until the iOS service (v0 spec M1b) exists.
- Sound IDs (next design, right after this one). Leave room for them in the data model (§6).
- Doors / delivery rules, groups ("frequencies"), typed messages, blocking, unfriending, deleting messages.
- Live word-by-word transcription. Transcripts appear after a message ends (§8).
- Over-the-air updates. Friends get a signed release APK by hand; updates are new APKs signed with the same key and installed over the old one (never uninstall first, since reinstall = new person). Revisit later.

**Anti-goals (a failure even if it works)**
- It looks like a chat app: a list of conversations, a navigation bar, screens that push and pop.
- It looks like the reference image: flat geometric stickers (circles, squares, triangles, clouds) with white capsule eyes. Our blobs are soft organic outlines with user-chosen eyes.
- Messy motion: things floating around constantly, morphing for no reason, bouncy overshoot. Motion has to mean something.
- Skeuomorphism: gloss, glows, glassy highlights, heavy shadows.
- Losing messages, or a stranger being able to talk to you without your code.

## 3. Constraints

- Everything in the v0 spec's §3 still applies (Expo SDK 58, Android first, Pixel 8 Pro + emulator, Linux dev machine).
- The relay runs on the VPS at `wss://talkie.jonathanb.dk` (Caddy → `127.0.0.1:8790`), deployed by CI on push to `main`. The database and audio files live on that VPS's disk.
- The native module owns all time-critical audio (capture, encode, network, playback, FCM wake). This design doesn't move any of that into JS.
- The shared app secret (`EXPO_PUBLIC_TALKIE_SECRET`) stays as a first gate that keeps random traffic out. It isn't identity.

## 4. Approaches considered (where people, friends and history live)

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Grow the relay.** Add SQLite (`bun:sqlite`, built in) to the existing relay for people, friendships and messages. Message audio goes in files next to it. The phone creates its identity on first run and keeps a private token. | No new services and no sign-in, and it reuses the relay's existing deploy. Cost: data lives on one VPS, and moving to real accounts later needs a one-time data move. |
| B | Supabase now (anonymous auth + Postgres + Storage) | Closer to the end state, with data off the VPS. But it's a second system, the relay would have to verify Supabase JWTs, and there are more moving parts before friends can use it. |
| C | Phone-only (friends and history stored on each phone) | Dropped. Friend codes still need a server lookup, and history is lost on reinstall. |

**Picked: A** (Jonathan, 2026-12-05). Supabase (v0 spec M3) is deferred until real sign-in is wanted.

## 5. The experience

### 5.1 Visual language (decided with Jonathan, from the prototype)
- **Background:** plain warm off-white (`#f6f5f2`). Text is near-black (`#1d1e22`), with secondary text in soft grey.
- **Blobs:** flat fill with a barely-there top-to-bottom tonal shift (top ≈ 10% lighter). No shadows, glows, highlights, gloss or blur.
- **Shapes:** soft organic outlines, generated as a closed smooth curve around a circle whose radius varies by a few low harmonics (see the prototype's `SHAPES` + `shapePath`). Six presets to start: round, pebble, bean, cloud, drop, lump. No geometric shapes.
- **Eyes:** eight styles to start (dots, ovals, tilted, wide, sleepy, happy, odd, cyclops). Eyes are dark on light colors and white on dark ones (luminance check). The "wide" and "cyclops" styles have white eyes with dark pupils.
- **Colors:** nine to start: `#ff6b4a #ffb547 #b9dd55 #3ccf9e #4aa8ff #7b6cff #ff6fa8 #c9b39a #2b2c31`.
- **Idle motion:** a very slight breath (scale ≈ 1.02 over ~5 s) and an occasional blink. Each blob is offset in time so they don't move in sync. Nothing floats or morphs while idle.
- **Wobble:** a blob's outline ripples **only** while that person's audio is actually live or replaying, and the ripple strength follows the audio loudness (§7.5). This is the main motion in the app.
- **Transitions:** one smooth ease-out (≈ 0.6 s, `cubic-bezier(.22,1,.36,1)`-like), no overshoot, everything moving together.
- **Message bubbles:** quiet rounded pills. Theirs are tinted with the friend's color (≈ 82% toward white), yours are neutral (`#eae9e5`). Small grey duration under each. While replaying, a subtle fill sweeps across the pill.

### 5.2 One continuous space
There's one screen. These are **states** of it, not pages. The same blob elements move between states (shared-element motion).

1. **Name.** A small grey blob with dot eyes in the middle, "what do your friends call you?", and a name field with a → button.
2. **Make your blob.** Your blob grows and becomes editable, with your name under it. Pickers for color, eyes and shape sit below. Every change redraws the blob immediately, with a short wobble as feedback. "that's me" finishes.
3. **Permissions.** Right after "that's me", ask for the microphone and notifications, then offer the battery exemption. Each comes with one short line about why. *(Builder's call on exact presentation, but it must stay in the same space: no new screen.)*
4. **Field (home).** Your friends as blobs with their names underneath. Whoever you talked to most recently is biggest and nearest the middle; the rest sit around them in fixed slots by recency, smaller as they go. Your own blob sits small in the top-right corner. On first entry, a pill shows your code for a moment. If you have no friends yet, the field shows a gentle empty state that points at your blob ("tap yourself to add a friend").
5. **Focus (one friend).** Tapping a friend moves them to the top and enlarges them, while the others shrink into a row along the bottom. Your history with them rises below as bubbles, newest at the bottom, scrollable upward for older messages. Tap a bubble to replay it. Tap a small friend in the bottom row to switch directly. Tap empty space to settle back into the field.
6. **You.** Tapping your own blob moves it to the middle and shows your code ("friends add you with this", tap to share via the Android share sheet), plus "edit my blob" (state 2 again) and "add a friend".
7. **Add a friend.** A code field in the same space. On success, the new friend's blob appears and settles into the field.

Android back gesture: Focus / You / Add → Field. On the Field, back leaves the app as normal.

### 5.3 Talking and listening
- **Hold any friend** (in Field or Focus) to talk to them. Tap means open, hold means talk; the hold threshold is ~230 ms.
- **Transmission starts only once the hold is confirmed** (Jonathan, 2026-12-05), so a tap never wakes a friend's phone. To hide the wait, native warms up the mic on touch-down and releases it if the touch turns out to be a tap. The extra ~0.2 s mouth-to-ear compared with the PoC is accepted.
- On press, the blob squeezes slightly ("getting ready"). At the talk cue (the existing `onTalkCue`, plus the haptic), it swells a little and starts wobbling with your voice, and a small pill reads "{name} hears you". On release it settles back.
  - In Field, a brief "sent to {name}" pill confirms the message, and that friend moves to the most-recent slot.
  - In Focus, your new bubble appears with "…" and fills in when the transcript arrives.
- **Incoming** (app open): audio plays through the native service exactly as now. The sender's blob wobbles with their voice. If you're focused on them, a new bubble appears with "…" and fills in when the transcript arrives; otherwise a small pill shows "{name}" while they talk, and they move to the most-recent slot when done.
- **Unheard marker:** a tiny droplet in the friend's color circles their blob when they have messages you haven't **heard** yet. A message counts as heard once it played out loud live (the existing `/played` ack) or you replayed it. Opening Focus alone doesn't clear it. *(Builder's call whether it orbits or just sits; it must stay calm.)*
- **Missed messages** (Jonathan, 2026-12-05): if a message can't be played live, the friend gets an ordinary notification, "Missed message from {name}", instead of auto-play. Tapping it opens the app straight into that friend's Focus. Missing includes a failed wake, the receiver never connecting, or a connection that dropped before playback finished. With no push token at all there's no notification, only the droplet. The message is in history either way. See §7.4.
- When the app isn't open, behavior is unchanged from the PoC: FCM wake, the native service plays, and the notification says who's talking.

### 5.4 Hidden debug screen
The current spike screen (`mobile/src/app/index.tsx`) moves to a hidden route, reached by long-pressing your own blob. It keeps working for latency trials and must still show the relay URL, warm mode, battery status and the event log.

## 6. Data (relay, SQLite)

The database file is `server/.data/talkie.sqlite`, and audio lives in `server/.data/audio/<msgId>.wav`.

```
users(
  id TEXT PRIMARY KEY,            -- uuid, also the walkie deviceId
  name TEXT NOT NULL,             -- 1–16 chars, trimmed
  color TEXT NOT NULL, eyes TEXT NOT NULL, shape TEXT NOT NULL,  -- validated against the preset lists
  sound TEXT,                     -- reserved for sound IDs, unused this round
  code TEXT UNIQUE NOT NULL,      -- friend code, e.g. FOG-MOSS-27
  token_hash TEXT NOT NULL,       -- sha-256 of the device's bearer token
  created_at INTEGER NOT NULL
)
friendships(a TEXT, b TEXT, created_at INTEGER, PRIMARY KEY (a, b))   -- stored both directions
messages(
  id TEXT PRIMARY KEY, from_id TEXT, to_id TEXT, codec TEXT,
  started_at INTEGER, ended_at INTEGER, duration_ms INTEGER, truncated INTEGER,
  audio_path TEXT,
  levels BLOB,                    -- loudness envelope, ~20 values/s, 0–255, for replay wobble
  transcript TEXT, transcript_status TEXT,  -- pending | done | failed | none
  heard_at INTEGER,               -- set by the /played ack (live) or a replay by the receiver
  missed_at INTEGER               -- set when the missed-message notification was sent
)
```

- **Friend codes:** two short, common, easy-to-say English words plus a two-digit number (`FOG-MOSS-27`), uppercase, generated server-side, unique. Codes are case-insensitive on input and ignore spaces and dashes. Codes never change this round.
- **Push registrations:** the existing `Registry` (FCM token per device) is keyed by user id from now on. It can stay a JSON file or move into SQLite (builder's call).
- **Retention:** keep everything. At PCM16/16 kHz, a minute is ~1.9 MB, which is fine for a few friends. Revisit when Opus lands or the disk fills.
- **Backups:** builder's call. A nightly copy of `.data/` on the VPS is enough.

## 7. Relay changes

### 7.1 Identity
- `POST /users {name, color, eyes, shape}` creates a user and returns `{id, code, token}`. The token is random (32 bytes, base64url) and is only ever stored hashed. The app keeps it in `expo-secure-store`.
- All new HTTP routes take `Authorization: Bearer <token>`, in addition to the existing shared secret. WebSockets accept the token as a query parameter, because the native client already uses query parameters.
- The native module's `configure()` gets `deviceId = user id`, `displayName = name`, and the token (added to `WalkieConfig`). The native side sends the token on `/tx`, `/rx`, `/ctl` and `/register`.
- `/tx` "start" is refused (an `error` frame, then close) unless `from` is the token's user **and** `to` is a friend. This is what stops a stranger from talking to you.

### 7.2 API (JSON over HTTP; all need the token)
- `GET /me` → your profile and code. `PATCH /me {name?, color?, eyes?, shape?}` → edit your blob.
- `POST /friends {code}` → adds the friendship both ways and returns the friend's profile. Errors: unknown code, your own code, already friends.
- `GET /friends` → friends with their profile, `lastMessageAt`, and `unheard` count. The field orders blobs by `lastMessageAt`.
- `GET /messages?with=<friendId>&before=<ts>&limit=50` → newest-first page of messages between you two: id, direction, times, duration, transcript, transcript_status, and the levels envelope (base64).
- `GET /messages/:id/audio` → the WAV file (only for the sender or receiver).
- `POST /messages/:id/heard` → the receiver replayed it. (Live plays are already marked heard by the existing `/played`, which now also sets `heard_at`.)
- **Live updates while the app is open:** a WebSocket `GET /events` that pushes `{type:"message", ...}` when a message to or from you starts and ends, `{type:"transcript", msgId, text}`, `{type:"friend", ...}` when someone adds you, and `{type:"profile", ...}` when a friend edits their blob. JS opens it while the app is in the foreground and refetches `/friends` on reconnect. *(Builder's call whether to fold this into the existing `/ctl` socket instead; `/ctl` is native-owned warm mode, so keeping them separate is the default.)*

### 7.3 Storing and transcribing
- When a message ends (normally or truncated), the relay writes its frames to a WAV file (PCM16 16 kHz mono; if the codec is Opus, decoding is needed, so store `.ogg` and let the transcriber accept it; builder's call while Opus is still a stretch goal). It computes the levels envelope, inserts or updates the `messages` row, and emits `/events`.
- Transcription runs off the request path in a small in-process queue, one at a time, with one retry. It goes behind an interface `Transcriber { transcribe(file, mime): Promise<string> }`.
  - The first implementation calls OpenAI's transcription API (`gpt-4o-mini-transcribe`, language auto-detect) using `OPENAI_API_KEY` from the VPS environment.
  - Without a key, the relay uses a no-op transcriber, and `transcript_status = none` shows as "no transcript" in the app.
- The relay restarting mid-transcription leaves `pending` rows. On startup, re-queue those.
- The in-memory `MessageStore` stays as-is for live delivery. Persistence happens alongside it, not instead of it.

### 7.4 Missed messages
- The delivery queue's give-up paths (`onUndeliverable`, connect timeout, and the end fallback when no `/played` ack ever arrives) mark the message missed and send a second kind of FCM data message, `{type: "missed", msgId, from, senderName}`, to the receiver. Without an FCM token, the receiver just sees it in history and the unheard droplet.
- `WalkieFcmService` branches on `type`. For `missed`, it posts a normal notification (its own channel, default importance) and does **not** start the walkie service or play audio. Tapping it deep-links to `talkie://friend/<from>`, which opens that friend's Focus.
- Several missed messages from the same friend collapse into one notification ("3 missed messages from Mia").
- The existing live `{msgId, from, ...}` payload stays as it is (it implicitly means `type: "live"`).

### 7.5 Loudness for the wobble
- **Live (talking, or hearing someone live):** the native module emits a new event `onLevel {msgId, role: "sender"|"receiver", level: 0..1}` at ~20 Hz from capture (`AudioRecord`) and playback (`AudioTrack`). This is RMS of the PCM frames, smoothed. JS drives the wobble from it.
- **Replay:** the app plays the WAV (`expo-audio`) and drives the wobble from the stored `levels` envelope, synced to the playback position.

## 8. App structure (mobile)

- **Rendering:** `@shopify/react-native-skia` draws the blobs (path generated from shape harmonics, so the wobble just perturbs the same function per frame) and `react-native-reanimated` runs the motion (the v0 spec's M5 plan). Bubbles, text and inputs are plain React Native views animated with Reanimated.
- **State:** a small store holding me, friends, the open friend's messages and the UI state (name / make / field / focus / me / add). It's fed by the HTTP API and `/events`. *(Builder picks the library; something light.)*
- **Identity on device:** on first launch with no stored token, run the Name → Make flow, call `POST /users`, store `{id, token}` in secure storage, then `configure()` the native module. On later launches, read the token and go straight to the Field.
- **Live transcript:** this round shows "…" until the transcript arrives after the message ends. Word-by-word live transcription, as the prototype's "Theo talks to you" showed it, is a later enhancement.

## 9. What's decided vs. left to the builder

**Decided with Jonathan:** approach A; no sign-in (name + blob + friend code); the visual language and the single-space model in §5.1–5.2; flat, calm motion, with wobble only for real audio; users design their own blob (color, eyes, shape); every message transcribed and replayable; sound IDs come next.

**Decided after the review (Jonathan, 2026-12-05):** missed messages get a normal notification, not auto-play (§5.3, §7.4); transmission starts at the hold threshold, not on touch (§5.3); distribution is a hand-shared signed APK, with OTA updates later (§2).

**Calls made in this doc (Jonathan can override):** the unheard droplet means not heard (played live or replayed), not "not opened"; relay changes stay off `main` until the new app is ready, so the deployed relay keeps serving the installed PoC until then; the debug screen and `server/scripts/inject.ts` run as real test users who are friends with the target (the script creates its bot user via `POST /users` and adds the target's code), with no bypass of the friend check; OpenAI `gpt-4o-mini-transcribe` behind an interface; instant two-way friendship by code; codes never change; keep all messages; transcripts appear after the message ends; Skia + Reanimated; the spike screen hidden behind a long-press on your blob; reinstall = new person; Android back gesture returns to the Field.

**Left to the builder:** state library; exact layout slots and sizes (the prototype's are a guide); permission-prompt presentation inside the space; how the unheard marker moves; `/events` vs. `/ctl`; registry storage; backups; Opus/ogg handling; test strategy beyond keeping `bun test` and the Kotlin unit tests green and adding relay tests for identity, friendships, the friend check on `/tx`, persistence and the transcription queue.

## 10. Order of work (suggested)

1. Relay: SQLite, users, tokens, friends, friend check on `/tx`, the `/events` socket. Tests.
2. Native: token in `WalkieConfig` + on all sockets; `onLevel` events.
3. App: blob renderer (Skia) + the Name → Make → Field → Focus → You states, wired to the API; the hidden debug screen.
4. Relay: message persistence, WAV + levels, transcription queue, history API. App: bubbles, replay, unheard marker.
5. Build a signed release APK (local release keystore, kept safe; JS bundled in, plus the secret and `google-services.json`), merge to `main` so the relay deploys, and hand it to two or three friends.
