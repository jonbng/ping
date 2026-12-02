# Live talk (calls without a call button) — design

Status: approved · 2026-12-02 · §5.1, §5.3, §5.5 and §8 revised 2026-12-02 (the call UI) · builds on [the v0 design](2026-11-30-talkie-v0-design.md), [friends and field](2026-11-30-friends-and-field-design.md) and [playback safety](2026-12-01-playback-safety-design.md)

## 1. Intent

When two friends trade voice messages quickly, they are already almost on a call. The only things in the way are the hold-to-talk button, the per-receiver queue, and waiting for each message to finish arriving. Talkie should let that conversation become a real, live, both-ways conversation without anyone pressing "Call" or opening a call screen.

Jonathan's idea, which this design is built around:

- **Interrupting is allowed within one conversation.** If your friend is talking to you, you can talk back while they're still talking. Messages from *different* people still queue.
- **This is truly live when both apps are open**, not voice messages that auto-play once buffered.
- **The latch.** While holding a friend's blob to talk, you slide sideways to lock your mic open, and keep talking without holding anything. When both people are latched, it's a call. Nobody pressed a button for it.
- **The latch only appears when the friend is there** (has Talkie open). Otherwise it's plain push-to-talk, so a hands-free stream can never go into someone's pocket.
- **Live talk is kept as transcripts only, no audio.** Long calls get an AI-generated summary in the history.

## 2. Goals, non-goals, anti-goals

**Goals**
- Presence: each person can see when a friend has Talkie open ("here").
- When both people are here, audio between them is live in both directions, with mouth-to-ear delay low enough to interrupt naturally (bar in §9).
- No queue within a conversation: you can talk while your friend is talking, including while one of their messages plays.
- The latch gesture, offered only when the friend is here.
- History: latched talk is stored as an interleaved per-speaker transcript, with an AI summary for long stretches. Its audio is deleted once transcribed.
- Moving between messages and live talk never loses words and never needs a handoff the user can notice.

**Non-goals (this round)**
- iOS. Android only, like the rest of the current build.
- WebRTC / a UDP transport (approach B, §4). It's the planned upgrade if A misses the delay bar.
- Group calls (three or more people). Live talk is between two people.
- Calls with a friend who doesn't have the app open (ringing, incoming-call screens, `ConnectionService`/telecom integration).
- Live word-by-word transcripts on screen during the call.
- Video.

**Anti-goals (a failure even if it works)**
- A call screen, a "Call" button, ringing, or anything that makes Talkie look like a phone or chat app.
- Hands-free audio reaching someone who isn't in the app (pocket, table, locked phone).
- Echo: hearing yourself back through the friend's speaker.
- Keeping audio of latched talk after it's transcribed.
- Losing words at any transition: latching, unlatching, a friend arriving, a friend leaving.
- Regressing the cold-wake path. Messages to a friend who isn't here behave exactly as they do today.

## 3. Constraints and dependencies

- Everything in the v0 spec §3 and the friends spec §3 applies (Expo SDK 58, Android, Pixel 8 Pro + emulator, Linux dev machine, the relay on the VPS behind Caddy).
- **Builds on two pieces of work that aren't on `main` yet.** It needs friends and field (people, friendships, SQLite on the relay, `/events`, the field/Focus UI, message history and transcription) and playback safety part 1 (the level decision, the `held` path, its blockers). Both exist as unmerged branches (`friends-field`, `playback-safety-1`), and neither contains the other. Live talk starts from a base that has both merged. Playback safety part 1 is a hard dependency, because third-person messages during a live stretch use its `held` path (§5.5).
- **Baseline first:** before building, measure today's mouth-to-ear delay with the receiver's app in the foreground (warm path, both on Wi-Fi). That tells us how far the §9 bar is from where we are.
- All time-critical audio stays native in `expo-walkie-service` (Kotlin). JS owns UI state and gestures.
- The relay protocol already carries `[seq][captureOffsetMs][payload]` frames over WebSockets. `Capture` already defaults to `VOICE_COMMUNICATION` (platform echo cancellation and noise suppression). `Player` uses `USAGE_MEDIA` + `CONTENT_TYPE_SPEECH`. `JitterBuffer` uses 20 ms frames with a pre-roll. `CatchUp` speeds playback up to 1.1x.

## 4. Approaches considered (the live audio path)

All three keep the buffered relay for cold wakes. They differ in how audio travels once both people are in the app.

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **Live mode on the existing relay.** When both are here, the relay forwards frames between them as they arrive, with no queue in that conversation. Phones switch to a small playback buffer and full-duplex audio with platform echo cancellation. | One pipe, so moving between messages and live talk is a change of settings, not a handoff. Per-speaker transcripts come for free because each side's audio already reaches the relay. Smallest change. Cost: TCP through the VPS, so on bad cellular a lost packet causes a brief stall rather than a skip, and the delay is higher than a call app. |
| B | WebRTC for the live path (e.g. LiveKit on the VPS, native Android SDK) | Call-grade delay and loss handling on UDP. Cost: a second transport with a mid-sentence handoff (the hardest part of this feature), a TURN server, and getting audio back to the relay for transcripts. |
| C | Peer-to-peer WebRTC | Dropped. Phones on cellular often can't connect directly, and transcripts would still need an upload. |

**Picked: A** (Jonathan, 2026-12-01). B is the planned upgrade if A misses the bar in §9. The experience in §5 is the same either way.

## 5. The experience

### 5.1 Presence ("here")
- A person is **here** while Talkie is in the foreground on their phone, on any state of the field (not only in your Focus). Locking the screen or going Home means not here, with one exception: **during a call, the screen turning off keeps you here** (Jonathan, 2026-12-02), so a call goes on with the phone in a pocket. During a call, going Home, switching apps, or unlocking into another app ends it.
- **Away vs. here is in the eyes** (decided with Jonathan, 2026-12-02, from the call prototype): a friend who is away looks drowsy, lids half down (eyes at ~42% height, a little lower). A friend who is here has their eyes fully open, and about once every 6 s glances up toward your blob in the corner for a second. No green dot, no badge. Richer states (sleeping, in school…) are a later idea.
- Presence changes are pushed over `/events` (§6.1) and settle within about a second.

### 5.2 Talking while both are here
- Holding a friend's blob still talks to them, from the field or from their Focus, exactly like today.
- If the friend is here, your audio reaches them live (§6.2) instead of being buffered and woken. They hear you as you speak.
- **Interrupting:** if they're talking to you (held or latched), you can hold their blob and talk back at the same time. Both of you hear each other.
- Held talk is still a **message**: stored with its audio and transcript, and shown as a bubble, as in the friends spec. Only latched talk is transcript-only (§5.4).

### 5.3 The call (locking in)
Revised 2026-12-02 with Jonathan, from two prototypes (`.superpowers/brainstorm/latch/`). The first one, a lock that buds out of the friend and is dragged onto your blob, was rejected. The second, "sit next to them", was chosen. The latch underneath (relay, native, utterances) is unchanged; only how it looks and how you get there changed. A call is a **state of the space**, like Focus.

- **Holding a friend who is here:** at the talk cue, your own blob drops down from the corner and waits beside them, under "slide onto yourself to stay on". Everyone else fades back. Letting go anywhere else floats you back up: it was just a message. A friend who isn't here gets the plain hold.
- **Sliding onto yourself locks you in** (a short buzz). That's the latch. Everyone else leaves, and you two sit side by side near the top. The live transcript runs underneath (§8): their lines on the left, yours on the right in a softer grey, word by word as they stream in.
  ```
     ( Mia )( you )        ← both locked in: touching, joined
   wait, are you home already
               yeah just got in, the bus was empty
   ok so saturday. are you driving or is Theo
        you're both on · tap yourself to hang up
  ```
- **Who's locked in:** when you both are, you scoot together until you touch, joined by a short liquid neck from their color into yours. When only you are, they sit a little apart and smaller, with "holds to talk" under their name (they talk by holding). A "seat" under locked-in blobs was tried and rejected as unclear.
- **Invited:** if a friend locks in with you while you're in the app, your screen moves into the call view. They're locked in, you sit apart and smaller, and their words already stream in. "{name} is on · tap yourself to join." Tapping yourself joins: it starts a live talk and locks it in at once. Tapping the empty background dismisses it until they lock in again. In the field, a friend who is locked in and waiting shows "on · hold to join" under their name.
- **Hanging up:** tap yourself. You float back to the corner, everyone returns, and "saved to your history with {name}" shows. The talk is in your history as a live stretch pill (§5.4).
- **Screen readers:** a friend who is here has a "talk live" action (joins directly). Your own blob is labelled with what tapping it does (hang up / join).
- The latch is offered only when the friend is here, engages at once on the phone, and is confirmed by the relay. If the relay rejects it (they just left), the call ends with "{name} isn't here", and what you said so far is kept as a held message.
- **One latch at a time:** holding someone else ends the current one.
- **The friend leaves** (screen off, app backgrounded) while you're locked in: the call ends ("{name} left"). The last thing you said before they left reaches them as a normal message through the cold path, cut from the last pause of 1 s or more within the final ~10 s, or the whole current utterance if there's no such pause. Words they already heard live may arrive again; that's accepted.
- **The screen turns off** during a call (locked, or it times out): the call goes on. Your mic keeps running under the microphone foreground service, and you stay "here". If you unlock into something other than Talkie (not back in front within ~1.5 s), that's leaving. *(Decided by Jonathan, 2026-12-02.)*
- **You leave** the app (Home, another app): the call ends and capture stops. Talkie never keeps a latched mic running once you've gone elsewhere.

### 5.4 History
- A **live stretch** starts when either person latches and ends when neither is latched (plus a few seconds of grace, so an unlatch and re-latch don't split it).
- In the friend's Focus, a live stretch is one pill among the message bubbles, with both blobs' colors and its length:
  - **Under 2 minutes:** the transcript shows inline, as alternating lines.
  - **2 minutes or more:** an AI summary (two to four sentences) shows instead. Tapping it expands the full interleaved transcript.

  ```
          ( hey are you home yet )  0:04
    ( no, still on the bus — )  0:03
   ╭──────────────────────────────────╮
   │ ◐◑ talked live · 14 min           │
   │ Planned Saturday: Theo drives,    │
   │ you bring the speaker. Mia might  │
   │ join after 9.                     │
   ╰──────────────────────────────────╯
          ( don't forget the cable )  0:02
  ```
- Held messages sent during a live stretch stay as their own bubbles with audio, placed by time around or after the pill. *(Builder's call whether they nest inside the expanded transcript too.)*
- The pill shows "…" until the transcript (and summary) are ready, like message bubbles do.
- There's no audio to replay for a live stretch.

### 5.5 Other people during a live conversation
- Messages from different people still queue (Jonathan).
- **During a live stretch** (either latch on), a message from a third person does **not** auto-play over the conversation. It takes playback safety's **held** path: the phone acks it as held (so the relay's queue moves on and Sam sees "will hear it later"), Sam's blob ripples silently, and a pill shows "Sam is talking · tap to listen". Tapping plays it over the call without leaving it (if Sam is still talking, it plays once the message ends). *(Built without ducking the call's audio; ducking needs native work.)* If not tapped, it waits in history. *(Builder's-check call: the queue can't wait for the call to end, which could take an hour.)*
- So the phone plays at most **two streams at once**: the conversation partner's, plus one tapped third-party message.
- Outside a live stretch, with both here and just holding to talk, the existing per-receiver queue applies to everyone except the person you're talking with.

### 5.6 Where audio plays
- Live talk plays through the **speaker** by default (you're looking at the screen). In communication mode Android defaults to the earpiece, so live mode selects the speaker explicitly (§7.1). Wired and USB headsets are used when connected. *(Builder's call: switch to the earpiece when the proximity sensor says the phone is at your ear.)*
- **Bluetooth headsets** use the call profile (SCO), like any call app: the headset's mic works, but audio is lower quality than music playback. *(Builder's-check call: the alternative, staying on the music profile, would mean talking into a phone that may be in your pocket.)*
- **Volume:** live talk uses the voice-call volume, so the volume keys adjust it during a call as people expect. Playback safety's music-volume handling doesn't apply to it. The phone switches between message mode and live mode only between streams, never mid-sentence, so the volume and route don't jump while someone is talking.
- Playback safety's wake-time decision doesn't apply to live talk: both people have the app open and in front of them, which is the strongest "loud is fine" signal there is. Its hard blockers still apply if one becomes active mid-call (for example a phone call starts): the live stretch ends and both latches release. **The blockers ignore Talkie's own live mode:** "a call is active" and "another app is recording" must not count Talkie's own `IN_COMMUNICATION` mode or its own mic (playback safety §6.1 needs that change).

## 6. Relay

### 6.1 Presence
- **The native live socket (§6.2) is the source of truth for presence**, because it's what audio is routed over. The service opens it when the app comes to the foreground and closes it on leaving (§5.1). It pings every few seconds, and the relay drops presence after about 10 s without a ping, so a network drop is noticed even when the socket doesn't close cleanly. *(Builder's call on the exact timings.)*
- The relay pushes `{type:"presence", friendId, here}` to friends over `/events` (which JS reads for the UI), and includes current presence in `/friends` responses.
- The relay also tracks **latches**: `{type:"latch", with:friendId, on}` from a client. It's accepted only when both are here, and is broadcast to the friend. Latch state is cleared when either side stops being here.

### 6.2 Live delivery
- Audio still goes out over `/tx` with the same frames. The `start` control gains `mode: "message" | "live"` (held vs. latched).
- When a `/tx` starts and the receiver is **here** and its native service holds an open **live socket** (below), the relay skips the delivery queue and the wake push for this message. It forwards each frame to the receiver immediately on arrival. This applies to both held and latched talk.
- **Live socket:** while here, the native service keeps one WebSocket open to the relay (`GET /live`, authenticated like `/ctl`). The relay sends `incoming` controls and the sender's frames over it. Today's binary frames have no stream id, so frames on `/live` carry a 1-byte stream index after the existing header, assigned in the `incoming` control. *(Builder's call: one socket per stream instead, or extending `/ctl` warm mode rather than adding `/live`.)*
- **Who gets through:** while A and B are both here, A's audio to B always skips B's queue and is forwarded live, whether held or latched, and whether or not B is transmitting (to A or to anyone else). B sending to a third person C never blocks A. The queue and its rules stay as they are for everyone else and for receivers who aren't here.
- If the receiver stops being here while a live stream to them is in flight, the relay falls back to the cold path for the rest of it: it enqueues the message with the frames buffered from the last pause, as described in §5.3.

### 6.3 Storage and transcription
- **Held messages:** unchanged from the friends spec (WAV + transcript + levels).
- **Latched talk:** the relay writes each speaker's latched audio to a temporary file and splits it into utterances at pauses (energy-based voice activity detection, roughly ≥ 700 ms of silence). It transcribes each utterance with the existing `Transcriber`, keeping its start time. The transcript is the utterances of both speakers, ordered by start time.
- **Tables** (added to the friends spec's SQLite): `live_stretches(id, a, b, started_at, ended_at, summary, status)` and `live_utterances(stretch_id, speaker, start_ms, end_ms, text)`. `status` is `pending | done | failed`.
- **Audio is deleted** once all utterances are transcribed (or failed after one retry). On relay restart, `pending` stretches are re-queued while their temp audio still exists; if it's gone, they're marked `failed`.
- **Telling friends:** onboarding (friends spec §5.2, the permissions step) gains one line saying that what you say is transcribed by OpenAI and long live talks are summarized by DeepInfra. *(Builder's-check call.)*
- **Summary:** for stretches of 2 minutes or more, once the transcript is done, the relay calls a `Summarizer { summarize(transcript): Promise<string> }`. It uses DeepInfra's OpenAI-compatible chat API (`deepseek-ai/DeepSeek-V4.1-Flash-1017` by default, `DEEPINFRA_SUMMARY_MODEL` to override) with a `DEEPINFRA_API_KEY` from the VPS environment. *(Switched from the Claude API on 2026-12-02.)* Without a key, there's no summary and the pill shows the transcript instead. The prompt asks for two to four plain sentences, in the language of the conversation, about what was decided or discussed.
- `/events` emits `{type:"live", stretch}` when a stretch starts, ends, and when its transcript and summary are ready. `GET /messages` returns live stretches interleaved with messages by time.

## 7. Phone (native `expo-walkie-service`)

### 7.1 Live audio mode
- While the live socket is open and a live stream is playing, or while transmitting to someone who is here, the service runs in **live audio mode**:
  - `AudioManager.mode = MODE_IN_COMMUNICATION`.
  - `Capture` always uses `VOICE_COMMUNICATION` in live mode, ignoring the `micSource` preference (its "mic" option turns echo cancellation off). On the Pixel, this source plus communication mode is what enables the platform echo canceller, which takes its reference from the output mix. `AcousticEchoCanceler` / `NoiseSuppressor` are attached only if `isAvailable()` and the Pixel test shows they help.
  - `Player` with `USAGE_VOICE_COMMUNICATION` + `CONTENT_TYPE_SPEECH` (voice-call volume stream, §5.6).
  - Routing: `setCommunicationDevice(...)` (API 31+, `setSpeakerphoneOn` below that) to pick the speaker, wired headset or Bluetooth SCO device per §5.6, and follow devices being connected and disconnected.
- Outside live mode, everything works as today (`USAGE_MEDIA`, playback safety's levels).
- Capture and playback run at the same time (full duplex). `RxScheduler`/`WalkieService` hold a single rx today; live mode needs up to two concurrent playback streams (§5.5), as two `AudioTrack`s with the third-party one ducking the partner's. This and full duplex are where most of the native work is.

### 7.2 Jitter buffer for live talk
- Live streams use a small, adaptive target: start around 60–100 ms and adapt to measured jitter. *(Builder's call on the exact algorithm.)*
- When the buffer grows past the target (after a stall), it catches up mainly by dropping silent frames, so delay doesn't build up over a long call. `CatchUp`'s speed-up is only a bonus: low-latency tracks often refuse time-stretching, and the code already falls back to 1.0x.
- Cold-path messages keep today's replay-from-frame-0 behavior.

### 7.3 Latch and capture
- Latching is a JS gesture. It calls into native to keep `Capture` running after the finger lifts, and the `start` control's `mode` becomes `live`. Unlatching sends `end`.
- Today a held message is one `/tx` socket from press to release, buffered in the relay's in-memory `MessageStore`. A latch can last an hour (about 115 MB of PCM per speaker), so **latched talk is split into segments**: one `/tx` message per utterance, capped at about 60 s, all tagged with the live stretch id. The relay keeps only the current segment in memory and appends finished ones to the stretch's temp audio (§6.3). A Wi-Fi blip loses at most the segment in flight, and the latch survives a reconnect within the presence timeout (§6.1). *(Builder's call on the exact cut rule.)*
- The microphone foreground service from v0 §6.3 runs for the whole latch, as a safety net so the proximity screen-off doesn't kill capture. Locking the screen or going Home counts as leaving (§5.1), so the latch releases.

### 7.4 Codec
- PCM16 at 16 kHz (32 KB/s each way) is fine on Wi-Fi. Opus (`MediaCodec`, API 29+) should come with this work if cellular measurements show stalls; it's listed in v0 §5.1 as a stretch step already. *(Builder's call whether to do it in this round or only if §9 needs it.)*

## 8. JS / UI

- Presence and latch state come from `/events` (and the native `onLatch`) into the app store.
- The call is its own small state (`talk/call.ts`: none → waiting → call, or invited), layered over the store's mode. `space/layout.ts` adds the seat beside a friend and the call layouts (both / only you / only them). `space/CallView.tsx` draws the transcript, the join and the hint. `Space.tsx` swaps layouts and dims the others.
- The gesture: `FriendBlob` tracks the finger in root coordinates and locks in when it reaches your waiting blob (`hold.latch`).
- **Transcript:** word by word. The relay streams each live utterance's text as `utterance` events (gpt-realtime-whisper, added separately). The call view merges those with held messages between you since the call began (`callLines`).
- The eyes in §5.1 (`Blob` `awake` / `glance`).
- The live-stretch pill in Focus (§5.4), with its expand behavior.
- The pills: "{name} is talking · tap to listen" (§5.5), "{name} left", "{name} isn't here", "saved to your history with {name}".

## 9. Measuring it

- Add a `live` flag to the latency marks and a mouth-to-ear measurement for live talk: sender capture time of a frame → receiver render time of that frame (both already clock-corrected per v0 §7).
- **Bar (builder's call, adjustable at review):** median ≤ 300 ms and p90 ≤ 500 ms on Wi-Fi; median ≤ 450 ms on cellular. 20-minute calls must not build up delay (the delay in the last minute within 100 ms of the first).
- **Echo:** both phones on speaker at normal volume, a 2-minute conversation, and no audible echo on either side.
- **No lost words:** latch, unlatch, friend arrives mid-message, friend leaves mid-sentence. In each case the counted-phrase test from v0 §7 has every word either heard live or delivered as a message.
- If the bar is missed after tuning, approach B (WebRTC) is the next step, and §5 stays the same.

## 10. Left to the builder

Marked inline as *builder's call*. Plus: the exact presence and latch-mark visuals (within the friends spec's visual language), log format, the summary prompt's wording, VAD thresholds, and how the `/live` socket and `/ctl` warm mode share code.
