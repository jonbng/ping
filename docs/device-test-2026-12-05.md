# Ping on a Pixel 8 Pro — device test, 5 Dec 2026

Tested on Jonathan's Pixel 8 Pro (Android 17, SDK 37, 1008×2244 at 360 dpi), USB debugging, account already on the phone since 3 Dec 2026. The phone talks to `wss://api.joinping.dk`. Local uncommitted server edits from later the same evening were not part of this run.

The cable came out twice. Everything below was done before the second disconnect. Replay, hold-to-talk, the camera lens, the debug screen, rotation, share, a killed-app wake, and a screen-off wake were not finished. Two settings were changed and not put back. See the last section.

## Build that was installed

The phone already had Ping 1.0.0, updated earlier the same day at 18:19, signed with the project debug key (`mobile/android/app/debug.keystore`, the well-known Android debug certificate). The newer release APK (`mobile/android/app/build/outputs/apk/release/app-release.apk`, built 18:43, 51 MB, production key `CN=Ping`) was rejected:

`INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match`

That APK was re-signed with the debug key already on the phone and installed over the existing app at 19:12. `firstInstallTime` stayed 3 Dec 2026 08:17, so the account was not wiped. `versionName` is still `1.0.0`, so the phone has no way to show that this build is newer than the 18:19 one. The bits are the 18:43 release bundle (minify on, JS embedded, not a Metro debug build), only the signature differs.

After install the process started, logged `Running "main"`, opened the control socket (`warm=false`), and reached `connected` with `txRoll=true` in about a second. No crash.

## What worked

**Account and field.** After unlock the field showed one friend, Injector, and your blob in the top right (pink, purple hair, one eye). Your name on the editor is Jonathan. Your code is SIX-GEM-77. Injector's eyes were shut, which matches a friend whose app is not open. Tapping your blob opens You. Android back from edit, sound, and add returns to the field. A second back from the field leaves the app.

**You.** Code, "edit my blob", "edit my sound", "add a friend", the out-loud row, the loudness row, the home row, and "translation · off" all render and take taps. The code reads SIX-GEM-77, with the line "friends add you with this · tap to share".

**Edit blob and edit sound.** Both open with the current choices selected (pink, one eye, pebble shape, whistle, high pitch). Back leaves without saving. Tapping "hum" selected that voice for the draft only. "that's me" was not pressed.

**Add a friend.**

- `FOG-MOSS-99` shows the pill "no one has that code". The field keeps the text.
- `SIXGEM77` with no dashes shows "that's your code". The relay accepts the code without separators.
- "scan theirs" turns your blob into the camera, pink ring, copy "point me at a friend's Ping code". The preview was almost black. The phone was on a desk, so this is likely the back camera facing a dark surface, not a failed open. There was no second code to scan, so decode was not tested.

**Thread.** Tapping Injector opens the history under the blob. Yours sit on the right, Injector's on the left. The test message sent while the phone was locked is there as "One, two, three, four, five, six." with duration 0:04 and no "· you". Other visible lines included "Hello.", "Wow.", "Jeg keder mig.", "Det keder mig.", "Hej, hej, hej. I don't know. Ikke.", "Hey Google, set an alarm for 30 a.m.", and one "no transcript" (0:03, yours).

**Translation sheet.** Opens from You. The switch stays off until a language is chosen. Languages listed: English, Dansk, Deutsch, Español, Français, Svenska, Norsk, Italiano, Português, Nederlands. "done" closes it. It was left off.

**Loudness and out loud.** One tap moved loudness from loud to max, and a sample played (the row changed; the sound itself was not recorded). One tap moved out loud from auto to "loud OK · 60 min".

**Set home.** The row shows "finding where you are…". The follow-up pill ("home saved" or the window message) was not captured. Before this tap the engine already had `atHome=true` from the geofence.

**Locked receive, process already alive, screen locked, on 4G.** At 19:14 a 4.2 s PCM16 message was sent to SIX-GEM-77 from the inject bot. The phone was on the fingerprint lock screen, ringer silent, Do Not Disturb off, not in a pocket, not face down, speaker route, media volume not zero. No Wi-Fi BSSID. Geofence said at home (last fix about 4010 s old). The app process was up but not visible.

| Mark | Value |
|---|---|
| Incoming | from Injector, message `60def6e2-ad43-439a-b643-6083145acd01` |
| Socket already open | `woken=0` (no push needed) |
| DNS / TCP / TLS | 13 ms / 72 ms / 325 ms |
| Rx connected | 488 ms |
| First audio out | 568 ms |
| First frame played | yes (`firstWordSeq0Played=1`) |
| Underruns | 0 |
| Truncated / skipped | no / 0 |
| Time spent at 1.1× catch-up | 3848 ms |
| Outcome | `played` |

568 ms to first audio, on cellular, with the screen locked, is a pass for this one trial. Catch-up at 1.1× for most of the clip is the designed policy (`CatchUp` speeds up while the backlog stays above 60 ms). The lock screen showed no Ping notification, which is right for a message that played.

The safety gate did not choose loud. The log is:

`LOUD rule=debug:always-loud (was BUZZ home) caps=[ringer]`

Silent ringer at home would have been a buzz. `alwaysLoud` defaults on (`Prefs.alwaysLoud` is on unless the string is `"0"`), and the debug screen calls it a testing aid. So this trial does not show what a normal locked phone does. It shows the loud path works while locked.

The system also logged, three times: "Foreground service started from background can not have location/camera/microphone access" for `WalkieService`. Playback still ran. A transmit started from that same background state would not get the microphone.

**Permissions and battery, read from the package.** Granted: microphone, camera, notifications, photos, coarse and fine location, Bluetooth connect. Not granted: background location. The app is on the device-idle whitelist (battery optimization already exempted). Importance is DEFAULT.

**Update broadcast.** On the process start right after install, `BootReceiver` logged `android.intent.action.BOOT_COMPLETED` and re-registered the home geofence. The geofence registered. The receiver also accepts `MY_PACKAGE_REPLACED`, which is the intent an update is supposed to send. Seeing `BOOT_COMPLETED` at that moment is odd. It did not break startup.

## What needs improvement

**1. A release build cannot update the phone people are actually using.** The installed app is debug-signed. The APK at `dl.joinping.dk` is production-signed. Android will not replace one with the other. The only forward paths are to keep shipping debug-signed builds to this phone, or to uninstall, which deletes the identity. `versionName` stays `1.0.0` either way, so an updated phone looks the same as the old one.

**2. "Always out loud" is on unless someone turns it off.** With the ringer silent, at home, the real decision was buzz, and the message still came out of the speaker. That is the wrong default for a pocket phone. The debug switch should default off, and the You screen should be the place a person overrides playback, which it already is (`out loud`).

**3. Home never shows whether it is set.** The row is hard-coded to "set it here" in `MeCard`. The engine already thought this phone was at home, and the row still said "set it here" after the "finding where you are…" pill. A person cannot tell home apart from "never set".

**4. The keyboard covers the friend blob on Add.** The lift in `Space` only moves the space far enough to keep the code field above the keyboard (`ADD_FIELD_Y`). On this phone that lift was zero, the field was already clear, and Injector's blob sat on the grey keyboard bar. The bottom row is part of the screen and should move with the field, or hide while the keyboard is up.

**5. The translation sheet is a tall empty card.** Content sits at the top. The rest of an almost full-screen white sheet is blank. "done" is plain text, not the black button used everywhere else. The switch is disabled until a language is picked, and the only clue is that it does not move. Say that a language has to be chosen first, and size the sheet to its content.

**6. Transcripts are uneven.** The counted test clip came back exact. Danish short lines came back exact ("Jeg keder mig.", "Det keder mig."). One 3 second message of yours is "no transcript". One 6 second message of yours is "Hey Google, set an alarm for 30 a.m.", which is not a real time. One 3 second message mixes Danish and English into "Hej, hej, hej. I don't know. Ikke." The pipeline works. Short and mixed clips still fail in ways a person will read.

**7. The top history line is unreadable.** The oldest visible bubble fades under the friend blob and is cut off mid-phrase. The fade is intentional. On this screen it hides a whole line, and nothing shows that the list scrolls.

**8. Wrapped chips leave one item on its own row.** Hair colors in the blob editor, and the "wood" voice in the sound editor, wrap so a single chip sits centered under a full row. The hair-style grid is also two uneven rows. Group them so a leftover chip does not float in the middle.

**9. Background microphone.** Android refused the microphone, camera, and location to the playback foreground service because it was started from the background while the phone was locked. Receive still played. Any path that starts a transmit from that service will get silence. Worth confirming on a real hold that begins with the phone locked.

**10. `fg=true` while the app was not visible.** At the moment of the locked receive the engine logged `fg=true focus=false interactive=true locked=true appVisible=false`. The gate used "not visible" and chose buzz, so this did not change the outcome. `AppVisibility.foreground` still said the activity was resumed while the lock screen was what the person saw. That flag should follow the lock screen.

## Scenario log

| Scenario | Result |
|---|---|
| Install newer build over the existing account | Worked after re-signing with the debug key. Production signature was rejected. |
| Cold start, JS bundle, relay socket | Worked. Connected in about 1 s. No crash. |
| Identity kept across the update | Worked. Same install date, You shows Jonathan and SIX-GEM-77. |
| Field with one friend | Worked. Injector centered, you in the corner. |
| You, edit blob, edit sound, back without saving | Worked. |
| Unknown code | Worked. "no one has that code". |
| Own code, with and without dashes | Worked. "that's your code" for `SIXGEM77`. |
| Scan UI | Opened. Preview nearly black. No code was scanned. |
| Focus and history | Worked. Sides, durations, and the test transcript are right. |
| Translation sheet open, language list, close | Worked. Left off. Switch stays disabled with no language. |
| Loudness cycle one step | Worked. loud → max. Not cycled back. |
| Out-loud cycle one step | Worked. auto → loud OK · 60 min. Not cycled back. |
| Set home | Pill "finding where you are…" appeared. Result pill not seen. Row label never changes. |
| Receive while locked, app process alive, 4G, ringer silent | Played out loud in 568 ms because always-loud is on. Real gate said buzz. |
| Replay a bubble | Not reached. The bubble's text node is not a separate clickable target, and the tap missed. |
| Hold to talk, including a too-short press | Not reached. |
| Live transcript while the thread is open | Not reached. |
| Drag your blob into the camera, take a photo, do not send it | Not reached. The "take or send a photo" action is on the blob, not its own node. |
| Long-press your blob for the debug screen | Not reached. A later back left Ping before the long-press. |
| Rotation | Not reached. The rotation command ran while another app was in front. |
| Share sheet | Not reached. |
| Receive with the app backgrounded (Home) | Not reached. |
| Receive with the process swiped away (push wake) | Not reached. `adb` cannot kill this app without force-stop, which would block push. Removing the task was next. |
| Receive with the screen off | Not reached. |
| Real gate with always-loud off | Not reached. |
| More than one friend, an empty thread, a photo in the thread | Not on this account. The only friend is Injector. |
| Scanning a real Ping code | No second code was available. |

## Settings left changed

These were still changed when the cable came out around 19:22.

- **Out loud** was auto. It is now **loud OK for 60 minutes** from about 19:21, so it should fall back to auto around 20:21 on its own.
- **Loudness** was loud. It is now **max**. That stays until it is tapped back: max → quiet → normal → loud.
- **Stay awake while plugged into USB** was turned on for the test (`stay_on_while_plugged_in`). The previous value was not read first. Turn it off in developer options if the screen should sleep while charging.
- Blob, sound, friends, and translation were not saved. Always-loud was not toggled.

## What to change first

1. Stop shipping two signatures. This phone has to move to the production key once, on purpose, or every "install the new APK" will keep failing.
2. Default always-loud to off, and re-run the locked silent-ringer case. The expected result is a buzz, not the speaker.
3. Make the home row report the real state, and keep the Add screen's friend blob clear of the keyboard.
4. Tighten the translation sheet, and look at the "no transcript" and "30 a.m." clips.
5. Finish the untested rows in the table on this phone: replay, a short talk to Injector only, lens, debug, background receive, and a swipe-away push wake.
