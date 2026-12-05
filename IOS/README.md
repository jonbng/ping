# Ping iOS — shared Android UI

This is the iOS host for the **same React Native / Skia interface** used by Android. It contains no separate SwiftUI screens.

`src`, `assets`, and `modules` are symlinks to `../mobile/`. The field, blob renderer, layouts, animation, gestures, onboarding, profile/sound makers, safety steps, live talk, threads, and photos all run from the Android application's source. UI changes in `mobile/src` apply to both platforms.

Only platform services differ: `mobile/modules/expo-walkie-service/ios` implements native audio capture, PCM streaming/playback, control sockets, sound synthesis, playback settings, and home location. The `.ios.ts` files adapt permissions and migrate the first iPhone build's Keychain identity. They do not replace screens or visual components.

## Build and run

Requires Node, CocoaPods, **Xcode 26 or newer (Swift 6.2+)**, and enough free space for React Native's frameworks and build output (allow at least 8 GB). Expo Modules JSI and its macro package require Swift tools 6.2; Xcode 16.4 cannot build this app, including when Expo modules are compiled from source.

```sh
cd IOS
npm ci
npm run prebuild -- --no-install
cd ios && pod install && cd ..
```

Open the generated `IOS/ios/Ping.xcworkspace`, choose **Ping**, and select an iPhone. The bundle identifier stays `dk.jonathanb.ping.ios`, so installation updates the first iPhone build. Choose your Apple development team under Signing & Capabilities if different from this checkout.

For development, `npm start` starts Metro. Select **Release** for a build that works without Metro. The native `ios/` directory is generated and ignored: change `app.config.js` or config plugins instead of editing generated files.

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

The UI is shared; OS capabilities still differ. The current relay only sends Android Firebase pushes, so this implementation receives while the application is open and fetches missed history when reopened. It cannot wake a suspended/terminated iPhone app. It has no Android battery exemption, Quick Settings tile, DND/ringer sensor, or pocket detection. iOS controls system volume; Ping does not increase it. Home location requires while-in-use permission.

The former SwiftUI experiment is no longer an application target. Its source was backed up outside the repository during replacement.
