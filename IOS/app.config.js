// The Android app's configuration and assets, with only the native iOS settings changed.
const { expo } = require('../mobile/app.json');
const { android, ...shared } = expo;
const apnsEnvironment = process.env.PING_APNS_ENVIRONMENT
  || (process.env.EAS_BUILD_PROFILE === 'testflight' ? 'production' : 'development');
if (!['development', 'production'].includes(apnsEnvironment)) {
  throw new Error('PING_APNS_ENVIRONMENT must be development or production');
}

module.exports = {
  ...shared,
  owner: 'johannesdk',
  extra: {
    ...shared.extra,
    eas: {
      ...shared.extra?.eas,
      projectId: '9e084bf1-69a4-4125-b90d-cf2f49d976a6',
    },
  },
  name: 'Ping - Talk to your friends…',
  platforms: ['ios'],
  ios: {
    ...expo.ios,
    icon: './assets/images/icon.png',
    bundleIdentifier: 'dk.johannes.ping.ios',
    appleTeamId: '5L74RXWG44',
    entitlements: {
      ...expo.ios?.entitlements,
      "com.apple.developer.push-to-talk": true,
      "aps-environment": apnsEnvironment,
    },
    infoPlist: {
      PingAPNSEnvironment: apnsEnvironment,
      UIBackgroundModes: ["push-to-talk"],
      NSMicrophoneUsageDescription: 'Ping uses your microphone to talk with your friends.',
      NSCameraUsageDescription: 'Ping uses the camera so you can send a photo with your voice.',
      NSLocationWhenInUseUsageDescription: 'Ping remembers home so it knows when voice may play aloud.',
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  plugins: expo.plugins.filter((plugin) => {
    const name = Array.isArray(plugin) ? plugin[0] : plugin;
    return !name.startsWith('./plugins/');
  }).map((plugin) => {
    if (Array.isArray(plugin) && plugin[0] === 'expo-build-properties') {
      return [plugin[0], { ...plugin[1], ios: { deploymentTarget: '17.0', usePrecompiledModules: false } }];
    }
    return plugin;
  }),
};
