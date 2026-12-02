# Playback safety — design

Status: approved · 2026-12-01

## 1. Intent

Talkie plays a friend's voice out loud the moment it arrives, without the receiver touching the phone. That's the product, and it's also the biggest risk: if a message plays out loud once or twice at a bad moment (in class, at work, next to someone sleeping), friends uninstall. This design decides, on the receiving phone and at the moment of the wake, **how loud a message is allowed to be**.

Jonathan's framing: accuracy matters above everything else. It's fine for this to be privacy-invasive (location in the background, Wi-Fi, calendar, sensors) because the app is only for his friends for now.

The two kinds of mistake don't cost the same. Playing out loud at a bad moment means an uninstall. Being too quiet when loud was fine means the user taps to listen. So **Loud needs positive evidence, and uncertainty always means quieter.**

## 2. Goals, non-goals, anti-goals

**Goals**
- Four delivery levels (§4), chosen on the phone at wake time without adding latency to the wake path.
- Hard blockers that no learned evidence can override.
- Learning, per person, where and when loud playback is fine, from onboarding answers, short in-the-moment questions, and the person's own behavior.
- An explanation for every decision ("why did it play?"), and a log good enough to train a model on later.

**Non-goals (this design)**
- A trained ML model (approach C, §5). It's planned as a later upgrade built on this design's logs.
- iOS. Android only, like the rest of the current build.
- Server-side delivery decisions or "doors" beyond the manual override in §6.6.

**Anti-goals (a failure even if it works)**
- Playing the message out loud when any blocker (§6.1) is active.
- Playing out loud based on a guess: a place Talkie has never seen, or a level picked because a signal was *missing*.
- Making the wake slower. The decision must not wait for GPS or the network.
- Playing at whatever the media volume happens to be (for example, left at maximum from the car).

## 3. Where it sits today

- `WalkieFcmService.onMessageReceived` → `WalkieService.startRx` → `beginRx`, which creates an `RxSession` and calls `player.start()` right away. `Player` uses `USAGE_MEDIA` + `CONTENT_TYPE_SPEECH` at the current media volume on whatever output is active. Nothing checks the situation.
- The friends-and-field design (branch `friends-field`, not merged yet) adds "heard" (the `/played` ack), missed-message FCM pushes (`type: "missed"`), replay from history, and an onboarding sequence (name → blob → permissions) in one continuous space. Sound IDs are being designed and built separately; the `sound` column is reserved.
- The v0 spec (§8) already anticipated this: "the receiving device decides, at push time, by checking the audio route."

This work starts after `friends-field` is finished and merged: its onboarding permissions step, history, replay and deep links. It doesn't wait for sound IDs (§6.4).

## 4. The four levels

| Level | What happens | Typical case |
|---|---|---|
| **Loud** | The message plays live (as today), at Talkie's own capped volume with a fade-in (§6.5) | Headphones; home during waking hours; a place learned as OK |
| **Sound ID** | The sender's sound ID plays, short and soft. The message is held (§6.4) | Fairly confident but not enough for the message; a familiar place that's not confirmed |
| **Buzz** | A per-friend vibration pattern, no sound. The message is held | Unsure; a new place; outside the home |
| **Silent** | Notification only. The message is held | Any blocker is active |

A held message is never lost. It's in history, it counts as unheard, and it can be played with **pick up to listen** (§6.4) or later from the notification or the app.

The sound ID gets a lower bar than the message because it reveals nothing and only lasts about a second.

## 5. Approaches

- **A. Rules and counts on the phone (chosen).** The phone keeps a cached summary of its situation, updated by events. At wake it reads the summary plus instant sensors and applies fixed rules, with learned place and time counts as one input. Fast, explainable, debuggable from logs.
- **B. The relay decides.** The phone reports its situation continuously. Rejected: the answer is always stale, headphone state lives on the phone, and constant reporting costs battery.
- **C. A trained model on the phone.** Rejected *for now*: there's no labeled data, and wrong answers can't be explained. Jonathan wants to upgrade to C later. A's decision log (§6.7) is designed to be C's training data, and the blockers stay as rules even then.

Jonathan picked A, built in three parts (§8).

## 6. Design

### 6.1 Blockers → Silent

If any of these hold at wake, the level is **Silent**, whatever else is true:
- Do Not Disturb is on (`NotificationManager.getCurrentInterruptionFilter() != INTERRUPTION_FILTER_ALL`). This includes Pixel Bedtime mode.
- A phone call or a VoIP call is active (`AudioManager.mode` is `IN_CALL` or `IN_COMMUNICATION`), or another app is recording.
- The current time is inside the person's sleep window (§6.3) and no headphones are connected.
- A calendar event marked busy is happening now (part 2; needs calendar permission). Headphones don't lift this one.

These cap the level at **Buzz** (no sound, vibration allowed), unless headphones are connected:
- **Ringer set to silent or vibrate.** This reverses the v0 spec's §7 rule that the ringer doesn't affect playback. That rule was about testing delivery. For automatic playback, switching to silent is the clearest "I'm somewhere quiet" signal a person gives. With headphones, the ringer doesn't matter.
- **Phone face down** (gravity mostly along −z, read at wake).
- **Phone in a pocket or bag** (proximity sensor near and low light, read at wake).
- **Media volume at 0.** The user chose quiet, so Talkie doesn't override it. This cap applies **even with headphones**: Talkie never raises the volume from 0. *(Builder's-check and review calls.)*

### 6.2 Evidence that allows sound

Evaluated top to bottom. The first match sets the most the level can be, still capped by §6.1:

1. **Headphones** → **Loud**, played through the headphones. Wired and USB headsets always count as headphones. A Bluetooth device counts only after the user confirms it's headphones (§6.6). Until then, a Bluetooth device the system reports as headphones gets at most **Sound ID**. So a speaker that reports itself as headphones can never play a message out loud. *(Builder's-check call.)*
2. **A Bluetooth device classified as a car** → Careful: **Sound ID**, Bold: **Loud**. **A device classified as a speaker** → **Buzz**: someone else may be listening. Classification starts from the Bluetooth device class and is confirmed by the user the first time the device connects (§6.6).
3. **Home** (connected to a saved home Wi-Fi, matched by BSSID, or inside the home geofence) during waking hours → **Loud**. On Careful, also **Loud** if it's more than 60 min before the sleep window, **Sound ID** within 60 min of it.
4. **A learned place and time bucket** (part 2) → Loud, Sound ID or Buzz depending on its counts (§6.3).
5. **Anything else** → **Buzz**.

**Talkie open on screen** (Jonathan, 2026-12-01): when the app is in the foreground with the screen on, Talkie treats it as if the user has already picked up the phone. Over the phone's own speaker the message plays **Loud** at the capped volume, through the earpiece if the phone is held to the ear (part 2). Only §6.1 still applies: the Silent blockers, and the ringer cap. Face down and pocket can't be true while the screen is in use. A Bluetooth route keeps its own rule (rule 2): an open app doesn't make a speaker or unconfirmed earbuds Loud. *(Review call, 2026-12-01.)*

A missing signal (permission denied, sensor unavailable, stale summary) never raises the level. If the location summary is older than its freshness limit, treat the place as unknown.

**Careful ↔ Bold** (onboarding and settings, default Careful) shifts the thresholds in rules 2–4. It never touches §6.1.

### 6.3 What Talkie learns

**Places.** A place is a cluster of locations plus the BSSIDs seen there. In part 1 the only place is home, from onboarding. Part 2 adds clustering: where the phone sits overnight, and where it sits for long stretches on weekdays.

**Time buckets.** Each place keeps counts per (weekday/weekend × 2-hour bucket).

**Counts.** Every bucket keeps a positive and a negative count. The level comes from the share of positives, but only above a minimum number of observations. Careful needs more observations and a higher share than Bold. The exact numbers are the builder's call, written as constants in one place, so tuning them means changing a single file.

**Labels** (part 2):
- *Strong negative, the "oh no" signal:* within 2 s of loud audio starting, the user lowers the volume, stops playback, flips the phone face down or covers it. One of these outweighs many positives, and it drops that place and bucket to Buzz right away.
- *Positive:* the user sends a message out loud from this place and bucket (where you talk, you can listen). The user taps "play out loud" after a Sound ID or Buzz. Loud playback finishes with no negative signal.
- *Weak negative:* after a Sound ID or Buzz, the user listens later instead, or listens with headphones.
- *Explicit:* answers to the in-the-moment questions (§6.6) count as strong labels.

**Sleep window.** One window for weeknights and one for weekends. It isn't asked (revised 2026-12-02): it starts from the defaults (23:30–07:30 on weeknights, 01:00–10:00 on weekends) and is learned from the phone's real nights. An inexact alarm samples the phone every half hour from 20:00 to 13:00, with no permission: is the screen on, and when is the next alarm clock. A night's sleep is the longest screen-off stretch of at least 4 h that starts after the screen was on; a lone screen-on sample between 01:00 and 05:00 is a glance and doesn't split it. It ends at the screen coming back on, or at that morning's alarm if that's later. With at least 3 weeknights (2 weekend nights) seen, the window is the median bedtime minus 30 min to the median waking plus 30 min, kept within 18:00–11:00 and 4–14 h long. During the first two weeks the learned window only ever *widens* the default one. A window set by hand is never overwritten. Part 2 can add the charger and stillness to this.

### 6.4 Held messages and pick up to listen

When the level isn't Loud:
- The phone plays the Sound ID or the vibration pattern, then posts a notification: "{name} is talking · lift to listen". Tapping it opens the app in that friend's Focus and replays the message there with the existing in-app replay. If the message is still being recorded, it plays once it's stored. *(Builder's-check call: part 1 doesn't get native background replay.)*
- **Until sound IDs ship**, the Sound ID level plays a built-in short, soft knock with a per-friend pitch. Once a friend's sound ID is cached on the phone (it's fetched when the friend list syncs, never at wake), it plays that instead. A sound ID that isn't cached falls back to the knock.
- **Bursts:** one Sound ID or Buzz per friend per 60 s. Later held messages in that window only update the notification ("3 messages from Mia"). *(Builder's-check call.)*
- **Pick up to listen** (part 2): the receive socket keeps buffering. If the user picks up the phone within 10 s (motion followed by the screen turning on, or the proximity sensor uncovering), the message plays. If the phone is held to the ear (proximity near while upright), it plays through the **earpiece** (`USAGE_VOICE_COMMUNICATION` routing) instead of the speaker. After 10 s the socket closes. The message stays in history.
- **Relay change:** the phone keeps the `/rx` socket open until the message ends, in both part 1 and part 2, then posts a new `/held` ack. `/held` frees the receiver's delivery queue (like `/played`), records the message as delivered but unheard, and skips the missed-message push for it. `/played` is still only sent when the message actually plays. The notification above replaces the missed push.
- **The sender sees it:** the relay sends a `held` event over `/events`. The sender's "{name} hears you" pill becomes "{name} will hear it later". The phone can only decide once the wake arrives, so the pill starts as now and changes when the event comes in. *(Builder's-check call.)*
- Playing a held message later from the notification or from history uses the existing replay path, at the capped volume.

### 6.5 Volume

When Talkie plays out loud (message or sound ID), it never raises the system volume, so other apps' audio is untouched. On the built-in loudspeaker the loudness comes from inside the app: a compressor with make-up gain and a peak limiter (the loudness setting picks the gain; Quiet plays the audio as it arrived). The user's media volume is the ceiling, so at a very low media volume a message stays quiet. In headphones Talkie caps the level at its own in-ear level by turning its own track down, from the volume curve in dB. Where the curve can't be read (Bluetooth absolute volume, Android below 9) and for replays (expo-audio), it lowers the music stream for the length of the playback instead and restores it afterwards. It ignores its own change when it watches for the user lowering the volume (§6.3). If the user presses a volume key during playback, Talkie keeps their level and doesn't restore over it. *(Builder's-check call.)* A 300 ms fade-in. The sound ID plays well below the message level (about −6 dB). Part 3 adjusts the speaker level to the background noise. The exact levels are the builder's call, tuned by ear on the Pixel.

### 6.6 Onboarding, questions in the moment, overrides

**Onboarding** goes in the friends-and-field permissions step, in the same continuous space:
Three steps (revised 2026-12-02: bedtime is learned, §6.3, and background location isn't asked for now).
1. "Are you home right now?", with one line on what this is for ("Talkie plays out loud at home and stays quieter when it isn't sure"). Either answer then asks for location while in use and nearby devices; calendar is asked in part 2. If the user denies a permission, continue without it. Yes → save the current BSSID(s) and a home geofence (about 100 m around the current location). No → in part 1, the first time the phone is on the same Wi-Fi inside the sleep window on two nights, ask "Is this home?". Part 2 replaces this with place clustering. The You state also gets a "set this as home" button at any time.
   Finding home finishes in the background (a pill says "home saved"), so the steps go on right away.
   Friends who already finished onboarding get these steps once, the first time they open the app after the update.
2. Careful ↔ Bold, defaulting to Careful.
3. Play a sample sound ID so the user knows what a knock sounds like.

**Questions in the moment** (one tap each, shown as a notification, at most one a day):
- A new Bluetooth audio device connects: "Is '{name}' headphones, a car or a speaker?" This is asked right away, outside the one-a-day limit, because it unlocks the most common Loud path. It's also in settings.
- The phone sits somewhere new for two separate weekdays (part 2): "You're here a lot. Can Talkie play out loud here?" Yes / Only the knock / No.
- The phone sits somewhere new overnight (part 2): "Is this home?"

**Manual override** from a quick-settings tile and the app: "Loud OK for 1 h", "Quiet until I'm home", "Quiet for 1 h". The override beats the evidence rules (a Quiet override also beats headphones) but never §6.1, except that "Loud OK" lifts the ringer, face-down and pocket caps (the user has said so in words).

### 6.7 Decision log

Every wake writes one record: msgId, the time, every input (each blocker, the audio route and device class, the place and its freshness, the bucket counts, the ringer, orientation, proximity, light, the setting, any override), the level chosen with the rule that decided it, and every outcome signal from the next 30 s (pickup, "oh no", replay later). It's stored on the device (JSON lines next to `walkie.log`) and posted to the relay (`POST /metrics/decision`), so Jonathan can review decisions together with friends and later train approach C on them.

The app shows the last decisions in a "why did it play?" view inside the hidden debug screen. One line each: "Buzz: unknown place (Fri 14:00), ringer normal".

### 6.8 Keeping the situation summary fresh (wake-path budget)

The wake path must not wait for anything slow. A `Situation` object is kept in Prefs and updated by events:
- Wi-Fi changes (`ConnectivityManager.NetworkCallback` with location info), the home geofence (Play services geofencing), and Bluetooth audio connects and disconnects. Activity transitions come in part 2.
- A location point is taken only on those events, or as an opportunistic last-known location. No continuous GPS.

At wake, `beginRx` reads the `Situation`, then reads the instant signals: DND, call state, ringer, the audio route, and one sample each from the accelerometer, proximity and light sensors, with a 150 ms cap. A sensor that hasn't answered in time counts as unknown (§6.2: unknown never raises the level). Then it picks the level. The relay socket keeps opening in parallel as today (EarlyRx), so the decision costs nothing on the Loud path.

## 7. Constraints and checks

- **Background location:** SSID and BSSID access and geofencing need fine location plus background location ("Allow all the time", granted on a separate settings screen on Android 11+). Onboarding has to handle that two-step flow. *For now (2026-12-02) background location isn't asked: home is matched by Wi-Fi BSSID and the geofence only while Talkie can read location, so a cold wake may read home as unknown and play more quietly.*
- **Sensors in a background wake:** the accelerometer, proximity and light sensors work in the mediaPlayback foreground service. Check this on the Pixel in part 1.
- **The mic from a background wake (part 3):** Android 14+ restricts while-in-use permissions for foreground services started from the background. Background-noise sensing depends on checking this. If it isn't allowed, drop it.
- **Bluetooth device class:** read via `BLUETOOTH_CONNECT` (Android 12+). The class is often wrong (many earbuds report as generic audio), which is why the user confirms it once.
- **Battery:** nothing polls. Everything is event-driven, plus the short sensor reads at wake.

## 8. Parts

1. **Safe by default.** The four levels and the gate in `beginRx`; blockers (§6.1, without calendar); evidence rules 1–3 and 5 (§6.2); Bluetooth device classification with the one-time question; onboarding (home, Careful ↔ Bold, sample) and the learned sleep window; held messages with the notification and the `/held` relay ack (without pick up to listen); Talkie's own volume and fade-in; the decision log and the "why" view; the manual override.
2. **Learning.** Place clustering and the place questions; time-bucket counts; behavior labels including the "oh no" signal; learned sleep window; calendar blocker; pick up to listen with earpiece routing.
3. **Sensing the room.** Background noise level and speech detection at wake (if Android allows it), crowd size from a Bluetooth scan, network-name hints (for example `eduroam` = a school, captive portal = public), and volume adapted to the noise.

Each part gets its own plan. Part 1 stands on its own: it prevents the worst cases even without learning.

## 9. Left to the builder

- Count thresholds, minimum observations and how much one "oh no" outweighs (one constants file).
- Volume levels and the sound ID level, by ear.
- The place clustering method (part 2).
- Exact copy and presentation of the onboarding steps, within the friends-and-field visual language.
- The per-friend vibration patterns (distinct, short, derived from the friend id).
