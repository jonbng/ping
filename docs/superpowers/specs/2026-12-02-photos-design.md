# Photos — design (prototype)

Status: prototype to try on device · 2026-12-02 · builds on the one-screen space (v0 §5.2) and hold to talk (§5.3)

## 1. Intent

Send a photo the way you send your voice: with your blob, in the field, without leaving the screen. A photo goes on its own: having to talk over every photo felt unnatural (decided 2026-12-03). No system photo picker, no camera screen, no grid. This round is a prototype to find out whether it feels right. The numbers below are first guesses.

## 2. The flow

1. **Pull yourself out.** Drag your corner blob down into the field. It grows to the middle of the screen and becomes the **lens**: the live camera shows inside your blob's own shape, and the outline keeps breathing. The friends step back (faded).
2. **Squeeze to shoot.** Press the lens and the shape squeezes in. Let go and it flashes white inside the shape. The photo drops out of the bottom of the lens as a **pebble**.
3. **Recent photos float in.** Under the lens, your last 9 photos drift as pebbles (rounded, slightly tilted, gently bobbing). Media access is asked the first time the lens opens. If it's refused, the lens works without them.
4. **Carry it to someone.** Drag any pebble. The lens settles back into your corner and the field comes back at full strength. The pebble follows your finger.
5. **Drop it on a friend.** Their blob squeezes in as the pebble passes over them. Let go there and they gulp it: the pebble shrinks into their blob, which squishes once, and the photo is sent.
6. **Let go anywhere else** and the pebble floats back to the lens.

On Android the camera's surface ignores opacity and transforms, so the camera view never animates: the squeeze and the fade-in are drawn over it (the mask squeezes; a copy of your blob fades away once the camera is live).

Back, or a tap on empty space, closes the lens.

## 3. Receiving

- A message can carry a photo. In the thread it shows as a rounded stamp in the bubble, slightly tilted, with the sender's color around it.
- **It develops.** Until you've seen it, the stamp is blurred and washed in their color. Once seen it comes into focus over about 1.5 s.
- **It lifts out.** A tap on the stamp flies the photo out of the thread: it untilts and grows to its own proportions in the middle, a soft bloom of their color swelling behind it while the space fades back. The stamp stays empty meanwhile. A tap (or back) flies it home into its stamp; so does flicking it up or down, and a small drag springs back. Opening it marks it seen.

## 4. Relay

- `messages.photo_path` holds a JPEG on the relay's disk, next to the audio. `MessageRow.photo` says one exists.
- `PUT /messages/:id/photo?to=<friend>` (sender only, `image/jpeg`, at most 8 MB). The app sends each photo as a **photo on its own**: a finished message with no audio and no transcript. (The relay can still attach a photo to an existing message of mine to that friend, and keeps a voice message that ended with no audio but has a photo; the app no longer uses that.)
- `GET /messages/:id/photo` for either side of the message.
- Event `{type:"photo", msgId, from, to}` to both once it's stored.
- No push for a photo on its own this round: it shows up as unheard on their blob.

## 5. Not this round

Older photos beyond the 9, video, captions, the live peek during a call, iOS, deleting photos, and saving received photos to the gallery.
