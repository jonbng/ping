# Ping iOS — shared Android UI

This is the iOS host for the **same React Native / Skia interface** used by Android. It contains no separate SwiftUI screens.

`src`, `assets`, and `modules` are symlinks to `../mobile/`. The field, blob renderer, layouts, animation, gestures, onboarding, profile/sound makers, safety steps, live talk, threads, and photos all run from the Android application's source. UI changes in `mobile/src` apply to both platforms.

Only platform services differ: `IOS/native-modules/expo-walkie-service/ios` implements Apple Push to Talk channel management, native audio capture, PCM streaming/playback, control sockets, sound synthesis, playback settings, and home location. Expo autolinking selects this iOS-owned module; the shared `modules` symlink remains available to JavaScript. Android keeps its existing native implementation. The `.ios.ts` files adapt permissions and migrate the first iPhone build's Keychain identity. They do not replace screens or visual components.

## Build and run

Requires Node, CocoaPods, **Xcode 26 or newer (Swift 6.2+)**, and enough free space for React Native's frameworks and build output (allow at least 8 GB). Expo Modules JSI and its macro package require Swift tools 6.2; Xcode 16.4 cannot build this app, including when Expo modules are compiled from source.

```sh
cd IOS
npm ci
npm run prebuild -- --no-install
cd ios && pod install && cd ..
```

Open the generated `IOS/ios/Ping.xcworkspace`, choose **Ping**, and select an iPhone. The bundle identifier is `dk.johannes.ping.ios`; Apple treats this as a separate app from the earlier `dk.jonathanb.ping.ios` build. Choose your Apple development team under Signing & Capabilities if different from this checkout.

For development, `npm start` starts Metro. Select **Release** for a build that works without Metro. The native `ios/` directory is generated and ignored: change `app.config.js` or config plugins instead of editing generated files.

## TestFlight with the current Expo SDK

Keep Expo SDK 58 and build on Expo's cloud machines. Your installed Xcode 16.4
is not used by this flow. The `testflight` profile in `eas.json` selects the
build image for the installed SDK, produces a signed Release build for physical
iPhones, and increments the build number remotely. Apple requires Xcode 26+
for App Store Connect uploads, including TestFlight.

Run from `IOS/` (keep the sibling `mobile/` directory: it supplies shared source,
assets, native modules, and app configuration):

```sh
npx --yes eas-cli@latest login
npx --yes eas-cli@latest init
```

Link the existing Expo project when prompted, or create one for this app. If EAS
cannot update the dynamic `app.config.js`, add the `extra.eas.projectId` value it
prints to the exported configuration, preserving any other `extra` fields.
Before building, set
`EXPO_PUBLIC_PING_SECRET` in that project's **production** environment on Expo.
It is a public build-time value embedded in the app, not an EAS secret variable;
do not commit it. The ignored local `.env.local` is not uploaded to cloud builds.

```sh
npm run build:testflight
npm run submit:testflight
```

The first build prompts for Apple signing credentials for team `5L74RXWG44`.
Use the App Store Connect app with bundle ID `dk.johannes.ping.ios` when
submitting. A paid Apple Developer account and access to that app are required.
After Apple finishes processing the upload, select the build in TestFlight and
add testers. Submission uploads a build; it does not release it on the App Store.

## Relay credentials

The first iPhone build's saved relay URL, secret, and identity are read from Keychain and migrated automatically. For a fresh installation, set `EXPO_PUBLIC_PING_SECRET` in `IOS/.env.local` before bundling (git-ignored). The default relay matches Android. No secret is checked in.

## Verify

```sh
cd IOS
npm run lint
npm run typecheck
npx expo export --platform ios --output-dir /tmp/ping-skia-bundle
```

The export checks that the shared UI resolves and bundles for iOS. A full Xcode build and device checks additionally verify native integration. Physical-device testing is needed for audio routing, echo cancellation, and microphone behavior.

## iOS limitations

The UI is shared; OS capabilities still differ. iOS uses Apple's Push to Talk
framework and APNs for background voice. It has no Android battery exemption,
Quick Settings tile, DND/ringer sensor, or pocket detection. iOS controls system
volume; Ping does not increase it. Home location requires while-in-use permission.

The former SwiftUI experiment is no longer an application target. Its source was
backed up outside the repository during replacement.

## Apple Push to Talk

Talk presses now join a native `PTChannelManager` channel and request transmission.
Recording waits for Apple's audio-session activation. System talk controls and
supported accessory buttons target the last friend selected with a talk press.
The channel uses full duplex to preserve Ping's latched live conversations.
Apple owns live session activation, deactivation, and microphone cues. Sound
previews use the channel's activated session without ending background listening.

This uses Apple's PushToTalk framework, not the Apple Watch Walkie-Talkie service.
Apple supplies the controls and session lifecycle, while Ping's existing PCM relay
continues carrying audio between iOS and Android.

The app configuration includes Push to Talk background mode, the Push to Talk
entitlement, and APNs entitlement. Regenerate the native project and install pods
before building. Enable Push to Talk and Push Notifications on the Apple Developer
App ID and regenerate signing profiles. EAS must sign production builds with the
production APNs environment.

### Background listening

The explicit microphone-permission action or a talk press joins the system channel.
Once joined, incoming voice can play while the app is backgrounded or the phone is
locked. The native runtime restores its Keychain identity at launch and fetches the
stream directly when an Apple PTT push arrives, without waiting for React Native.
Quiet overrides, sleep hours, interruptions, and system volume still apply.
Leaving the channel in Apple's system UI stops background reception. Force-quitting
the app or leaving the system channel requires opening Ping and rejoining; this is
not an always-running service. Before the device's first unlock after reboot, the
saved credentials remain unavailable.

The relay registers ephemeral channel tokens with the authenticated `/register`
endpoint. iOS registrations include `platform: "ios"` and the APNs `environment`.
The relay uses APNs even if a stale control socket remains attached. Tokens are
removed when the channel ends, when warm mode is disabled/sign-out runs, or when
APNs reports them expired. Token removal checks the token value so a late response
cannot delete a new registration.

On the Bun/VPS relay, configure these variables in the service environment:

```sh
APNS_KEY_PATH=/absolute/path/to/AuthKey_KEYID.p8
APNS_KEY_ID=YOUR_APPLE_KEY_ID
APNS_TEAM_ID=5L74RXWG44
APNS_BUNDLE_ID=dk.johannes.ping.ios
```

Keep the Apple APNs signing key on the server. It must permit Push to Talk pushes
for this app. The sender signs ES256 provider tokens and uses HTTP/2, push type
`pushtotalk`, topic `dk.johannes.ping.ios.voip-ptt`, immediate priority, and zero
expiration. Existing Android Firebase delivery is preserved. The experimental
Cloudflare Workers relay does not implement this APNs path.

`PING_APNS_ENVIRONMENT` controls both the signed entitlement and the native token
registration. The `testflight` EAS build profile defaults to `production`; local
builds default to `development`. Set it explicitly for any additional distribution
profile. Build and install a new native app after changing this setting.

**Activation still requires deployment:** install an APNs key, deploy the updated
relay, enable the Apple App ID capabilities, regenerate provisioning profiles, and
build/install the native app. Code checks cannot verify real APNs delivery or
locked-device audio without signed physical devices.

Verify on two physical devices with valid signing: join, hold/release, fast release
while joining, system controls, wired accessories, incoming audio, live duplex,
phone-call interruptions, channel leave, sound previews, and iOS-to-Android audio.
