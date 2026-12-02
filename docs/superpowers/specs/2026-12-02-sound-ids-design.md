# Sound IDs — design

Status: draft for review · 2026-12-02 · builds on [friends and field](2026-11-30-friends-and-field-design.md) (the `users.sound` column it reserved) and [playback safety](2026-12-01-playback-safety-design.md) (the **Sound ID** level, `Knock.kt`)

## 1. Intent

Everyone in Talkie gets a short sound that is theirs, the way their blob is theirs. When a friend's message can't play out loud, you hear their sound and know who it is without hearing what they said. The sound also turns up at a few small moments in the space, so you learn your friends' sounds by ear without trying.

You make your sound the way you make your blob: pick from a few rows, hear it right away, and say "that's me". Any combination sounds good. A sound ID never contains words, is never loud, and lasts under a second.

## 2. Goals, non-goals, anti-goals

**Goals**
- A sound maker with three pickers (voice, motif, pitch) as its own step right after making your blob, also reachable from the You state.
- Every person has a sound from day one. Existing users get one derived from their blob.
- A friend's sound plays (a) for held messages (replacing the built-in knock), (b) at a few in-app moments (§5.3), and (c) for missed-message notifications (§5.4).
- Your friends hear the sound you made. Changing it reaches them like a blob edit does.

**Non-goals (this round)**
- Recorded sounds, uploaded audio, or a free-form note editor.
- Playing the sound before a loud message (decided 2026-12-02: no extra delay on messages).
- Sounds for live talk events (latching, a call starting or ending).
- Making sure two friends' sounds differ. With 144 combinations, a clash among a handful of friends is unlikely and harmless.
- iOS.

**Anti-goals (a failure even if it works)**
- Something that sounds like a ringtone, an alert or a notification "ding". It should sound like a small, friendly signature.
- A sound ID louder than the Sound ID level, or one that plays when playback safety says Silent or Buzz.
- Sounds in the space that pile up or repeat: a friend popping in and out of the app shouldn't sound every time.
- A maker that can produce something harsh, long or unpleasant.

## 3. What exists today

- `users.sound TEXT` exists in SQLite and is unused. `/friends`, `PATCH /me` and the `profile` event carry name, color, eyes and shape.
- `Knock.kt` plays the Sound ID level. It reads `files/sounds/<friendId>.wav` (16 kHz mono PCM16, cut to 1 s, peak at most half scale, 30 ms fades) and falls back to a two-note sine knock pitched per friend. Nothing writes that file yet. One knock or buzz per friend per 60 s. It plays well below message level through `VolumeArbiter` and the loudener, and never raises system volume.
- The safety onboarding has a step, "here's what a knock sounds like", that calls `playSampleKnock()`. The You card replays it.
- Missed messages (`type: "missed"` FCM) post on the `missed` channel with the system's default notification sound. Held messages use a silent channel because the knock already played.

## 4. Approaches considered (what a sound ID is, on the wire)

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **A recipe.** `sound` holds a tiny JSON recipe (`{"v":1,"voice":"pluck","motif":"up","pitch":"mid"}`). The phone synthesizes the audio natively when it plays it. | Tiny, validated like the blob presets, no files to sync or cache, and works on a cold wake from Prefs alone. Cost: the synth lives in Kotlin (and later Swift), so iOS must match by ear. |
| B | Render a WAV once (on the phone or relay), store and serve it, and cache it on each friend's phone at sync | Matches `Knock.kt`'s existing file path. But it adds a file per user, a fetch per friend, cache invalidation on edit, and a missing file on a cold wake falls back to the knock. |

**Picked: A.** `Knock.kt`'s file lookup is replaced by a recipe lookup in Prefs. A friend whose recipe is unknown or unusable still gets the knock.

## 5. The experience

### 5.1 The sound maker

A new state of the space, **make your sound**, right after **make your blob** ("that's me") in onboarding. It also opens from the You state as "edit my sound", next to "edit my blob".

- Your blob sits where it was in the blob maker, with "your sound" under it. Below it are three picker rows, in the same style as the blob maker's rows:
  - **voice** (6): marimba, pluck, bell, whistle, hum, wood. Each choice is a small round chip with an icon.
  - **motif** (8): short note shapes drawn as tiny dot contours, such as ↗, ↘, ↗↘, ↘↗, •• ("knock-knock"), •••, ↗↗ and ↘•. Two to four notes, all under 900 ms.
  - **pitch** (3): low, mid, high.
- Every tap plays the sound right away, and your blob wobbles to it (the wobble rule: motion only for real audio). Tapping your blob replays it.
- "that's me" saves it and moves on to the permissions step. In onboarding the sound starts at your blob's default (§6.2), so "that's me" without touching anything is fine.
- Copy (builder's call within this tone): title "make your sound", one quiet line under it: "friends hear this when you can't be heard".
- **Existing users** get their derived default when the relay migrates (§6.2). The first time the app opens with sound IDs, a pill says "you have a sound now · change it". Tapping it opens the maker. It shows once.

### 5.2 Held messages

Unchanged from playback safety §6.4, except that the Sound ID level plays the sender's sound ID instead of the knock. The safety onboarding step becomes "here's what you'll hear when a message waits for you", and plays a fixed sample recipe (not your own sound, so you don't mix up "my sound" and "someone is talking"). The You card's sample button is replaced by your own sound (tap your blob).

### 5.3 In-app moments

Only while Talkie is open on screen. They play at the Sound ID level, and the friend's blob wobbles to the sound.

- **A friend arrives** (becomes here). At most once per friend per 10 minutes, so popping in and out isn't noisy.
- **A new friend** settles into your field, on both sides: you added their code, or they added yours.
- **Tapping the friend you're focused on** (the big blob at the top) plays their sound. Tapping a friend in the field still opens Focus, with no sound.

They stay quiet when:
- you're talking, a message is playing, or a live stretch is on (either latch)
- the ringer is on silent or vibrate (the blob still wobbles, so the moment stays visible)
- any playback safety blocker is active (a phone call, another app recording, and so on)

### 5.4 Notifications

- **Missed message.** The notification itself goes silent. When the `missed` push arrives, the phone runs the playback safety decision (`decide`, same inputs as a wake). Then:
  - Loud or Sound ID → the sender's sound ID plays at the Sound ID level
  - Buzz → the friend's buzz pattern
  - Silent → nothing
  It shares the knock's 60 s per-friend window and is written to the decision log with `kind: "missed"`. Android doesn't let an app change a channel's sound after creation, so this needs a new silent channel (`missed-v2`), and the old `missed` channel is deleted.
- **Held message.** Already silent, with the sound played first (§5.2).
- **"{name} is talking"** (the foreground service notification while a message plays out loud) stays as it is. The message itself is the sound.

## 6. Data and relay

### 6.1 The recipe

`users.sound` holds `{"v":1,"voice":<voice>,"motif":<motif>,"pitch":"low"|"mid"|"high"}`. The relay validates it against the preset lists, like color, eyes and shape. Any other shape is rejected with 400. `v` leaves room for new voices or a different synth later. A phone that doesn't know a `v` or a preset plays the knock.

The lists live in one shared catalog, next to the blob presets (`mobile/src/blob/catalog.ts` and `server/src/avatar.ts`). Kotlin keeps its own copy, checked by a test against a JSON fixture generated from the TS catalog.

### 6.2 Defaults from the blob

`defaultSound(color, eyes, shape)` is a stable function on the relay:
- shape picks the voice
- eyes pick the motif
- the color's luminance picks the pitch (dark → low, light → high)

The startup migration fills it in for every user whose `sound` is null. `POST /users` accepts `sound` and uses the default when it's missing, so older app builds still create users who have a sound.

### 6.3 API

- `POST /users` and `PATCH /me` accept `sound`.
- `/friends` rows, `toPublic` (so the `profile` and `friend` events) and `/me` include `sound`.
- No new endpoints.

## 7. Phone

### 7.1 Synth (`SoundId.kt`)

`renderSoundId(recipe, sampleRate = 16_000): ShortArray`. It's pure, deterministic and unit-tested.

- **Notes** come from one major pentatonic scale, so every motif sounds pleasant. Pitch shifts the whole motif by an octave (low/high) around a mid root.
- **Voices** are simple synthesis, with no sample files:
  - pluck: Karplus–Strong
  - marimba and wood: a few decaying modes
  - bell: two-operator FM with a long decay
  - whistle: a sine with a slow attack and light vibrato
  - hum: a soft formant-filtered tone
  Each note has its own envelope. There are no hard onsets, so nothing clicks.
- **Output:** at most 1 s, with a peak exactly at the existing sound ID cap (half scale) after normalizing, and 30 ms edge fades. So all 144 sound equally loud, and `Knock.kt`'s existing level handling applies unchanged.
- The exact timbres, note lengths and motif shapes are tuned by ear on the Pixel speaker. A dev route, `dev-sounds` (like `dev-blobs`), plays all 144.

### 7.2 Where the recipes live

- JS hands native the friends' recipes after every `/friends` sync and every `profile` or `friend` event: `Walkie.setFriendSounds({ [friendId]: recipeJson })`. They're stored in Prefs (a small map; Prefs is what the cold-wake path reads).
- `Knock.soundFor(friendId)` reads the recipe from Prefs, then calls `renderSoundId`. If there's no recipe, or it's invalid, it falls back to the knock. The `files/sounds/` lookup is removed.
- Nothing is fetched at wake, as before.

### 7.3 Native API additions

```ts
setFriendSounds(map: Record<string, string>): Promise<void>
playSoundId(recipeJson: string, opts?: { friendId?: string; moment?: "maker" | "arrive" | "added" | "tap" }): Promise<void>
// emits onLevel { role: "sound", friendId } while it plays, so the blob can wobble
```

- `playSoundId` with `moment: "maker"` (your own sound in the maker, or tapping yourself) plays whatever the ringer says, at the Sound ID level. You're asking to hear it.
- The other moments apply §5.3's quiet rules natively: ringer, blockers, an active rx/tx/live stretch, and the 10-minute arrive window (stored per friend in Prefs).
- `playSampleKnock()` becomes `playSampleSound()`, with a fixed recipe.

### 7.4 Missed path

`WalkieFcmService`, on `type: "missed"`:
1. Read the inputs.
2. Run `decide()`.
3. Call `Knock.playThrottled` with the result's level (Loud maps to Sound ID).
4. Post the silent `missed-v2` notification.
5. Write the decision log.

This stays inside the FCM handler's time budget. The input read is already bounded at 150 ms.

## 8. App (JS)

- **Store:** `sound` on me and on friends. Sync to native after every friends change (debounced).
- **`SoundMaker.tsx`:** a new state between `make` and the permissions/safety steps. It reuses the blob maker's picker row component. The motif icons are drawn with Skia (dots on a tiny staff-less grid).
- **Moments:** presence (here: false → true) triggers "arrive". A `friend` event, or a successful add, triggers "added". A tap on the focused blob triggers "tap". The wobble is driven by the `onLevel` events with `role: "sound"`.
- **One-time pill:** "you have a sound now · change it", shown once for users who onboarded before sound IDs.

## 9. Testing

- **Relay** (`bun test`): recipe validation (good, bad, missing fields, unknown `v`), the default derivation is stable and always valid, the migration fills nulls only, `sound` appears in `/friends`, `/me` and the `profile` and `friend` events, and older clients without `sound` still create a user.
- **Kotlin:** `renderSoundId` for every combination:
  - deterministic
  - non-silent
  - ≤ 1 s
  - peak at the cap
  - no sample jump over a click threshold at note boundaries
  - the catalog matches the TS fixture
  - `soundFor` falls back to the knock on a missing or invalid recipe
  - the missed path maps each level correctly (Silent → nothing, Buzz → buzz, Sound ID and Loud → sound)
  - the arrive window
- **App** (`bun test src`): the default recipe for a new user, the maker state flow, and the moment triggers (arrive only on false → true, never during a live stretch).
- **By ear on the Pixel:** all 144 in `dev-sounds`, a held message in a café-like setting, a missed message with the ringer on silent (it must stay quiet).

## 10. Decided vs. left to the builder

**Decided with Jonathan (2026-12-02):** composed sound IDs (not recorded, not a library). They play for held messages, at in-app moments and for notifications, but not before loud messages. The maker uses three pickers. It's its own onboarding step after the blob, also reachable from the You state.

**Calls made in this doc (Jonathan can override):**
- recipe on the wire, synthesized on the phone (§4)
- six voices, eight motifs, three pitches
- existing users get a default from their blob, plus a one-time pill
- the arrive sound at most once per 10 min per friend
- in-app moments follow the ringer
- a tap on the focused friend plays their sound; a tap in the field doesn't
- the safety onboarding sample is a fixed recipe, not your own
- the missed-message sound goes through `decide()`
- no clash detection between friends

**Left to the builder:** the exact timbres, note lengths and motif shapes (by ear), the voice and motif icons, copy within the tone above, how `setFriendSounds` is debounced, and the internal structure of `SoundId.kt`.

## 11. Order of work (suggested)

1. Relay: recipe validation, `defaultSound`, migration, API fields. Tests.
2. Kotlin: `SoundId.kt` synth plus tests, and the `dev-sounds` route. **Stop and tune by ear before going further**: the synth's quality is what makes or breaks this feature.
3. Kotlin: Prefs recipe map, `setFriendSounds`, `Knock.soundFor` from recipes, `playSoundId` with the moment rules, `playSampleSound`.
4. Kotlin: the missed path through `decide()` and the `missed-v2` channel.
5. App: store fields and native sync, `SoundMaker` step and "edit my sound", the moments and wobble, the one-time pill, the safety step copy.
