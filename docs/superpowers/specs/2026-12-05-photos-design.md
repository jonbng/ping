# Photos — design (prototype)

Status: prototype to try on device · 2026-12-05 · builds on the one-screen space (v0 §5.2) and hold to talk (§5.3)

## 1. Intent

Send a photo the way you send your voice: with your blob, in the field, without leaving the screen. No system photo picker, no camera screen, no grid. This round is a prototype to find out whether it feels right. The numbers below are first guesses.

## 2. The flow

1. **Pull yourself out.** Drag your corner blob down into the field. It grows to the middle of the screen and becomes the **lens**: the live camera shows inside your blob's own shape, and the outline keeps breathing. The friends step back (faded).
2. **Squeeze to shoot.** Press the lens and it squishes. Let go and it blinks (a white flash inside the shape). The photo drops out of the bottom of the lens as a **pebble**.
3. **Recent photos float in.** Under the lens, your last 9 photos drift as pebbles (rounded, slightly tilted, gently bobbing). Media access is asked the first time the lens opens. If it's refused, the lens works without them.
4. **Carry it to someone.** Drag any pebble. The lens settles back into your corner and the field comes back at full strength. The pebble follows your finger.
5. **Talk over it.** Rest the pebble on a friend for a moment (the hold-to-talk threshold) and you're talking to them, exactly like holding their blob. Let go anywhere: the photo goes with what you said. Drop it on a friend straight away and it's sent on its own.
6. **They gulp it.** The pebble shrinks into the friend's blob, which squishes once.
7. **Let go anywhere else** without talking and the pebble floats back to the lens.

Back, or a tap on empty space, closes the lens.

## 3. Receiving

- A message can carry a photo. In the thread it shows as a rounded stamp in the bubble, slightly tilted, with the sender's color around it.
- **It develops.** Until you've heard the message (or seen a photo sent on its own), the stamp is blurred and washed in their color. When it's heard it comes into focus over about 1.5 s.
- A tap on the stamp opens it large over the space. A tap anywhere puts it back. Opening a photo sent on its own marks it heard.

## 4. Relay

- `messages.photo_path` holds a JPEG on the relay's disk, next to the audio. `MessageRow.photo` says one exists.
- `PUT /messages/:id/photo?to=<friend>` (sender only, `image/jpeg`, at most 8 MB). If the message exists (a voice message I sent to that friend), the photo is attached to it. Otherwise it's a **photo on its own**: a finished message with no audio and no transcript.
- A voice message that ends with no audio but has a photo is kept (as a photo on its own).
- `GET /messages/:id/photo` for either side of the message.
- Event `{type:"photo", msgId, from, to}` to both once it's stored.
- No push for a photo on its own this round: it shows up as unheard on their blob.

## 5. Not this round

Older photos beyond the 9, video, captions, the live peek during a call, iOS, deleting photos, and saving received photos to the gallery.
