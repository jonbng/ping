// The Android app's configuration and assets, with only the native iOS settings changed.
const { expo } = require('../mobile/app.json');

module.exports = {
  ...expo,
  platforms: ['ios'],
  ios: {
    ...expo.ios,
    icon: './assets/images/icon.png',
    bundleIdentifier: 'dk.jonathanb.ping.ios',
    appleTeamId: '5L74RXWG44',
    infoPlist: {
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
