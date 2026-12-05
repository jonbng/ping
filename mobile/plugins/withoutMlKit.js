const { withAppBuildGradle } = require('@expo/config-plugins');

const MARKER = '// ping-without-mlkit';

// expo-camera ships prebuilt, so its barcodeScannerEnabled: false doesn't stop it from
// pulling in ML Kit (barcode + document scanner, ~5 MB of native code per ABI). Ping uses
// neither, so drop them from release builds. Debug keeps them: the dev launcher's QR
// scanner needs barcode scanning.
const BLOCK = `
${MARKER}
configurations.matching { it.name.toLowerCase().contains('release') }.configureEach {
    exclude group: 'com.google.mlkit', module: 'barcode-scanning'
    exclude group: 'com.google.android.gms', module: 'play-services-mlkit-barcode-scanning'
    exclude group: 'com.google.android.gms', module: 'play-services-code-scanner'
    exclude group: 'com.google.android.gms', module: 'play-services-mlkit-document-scanner'
    exclude group: 'androidx.camera', module: 'camera-mlkit-vision'
}
${MARKER}-end
`;

module.exports = function withoutMlKit(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(MARKER)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(/\s*$/, '\n') + BLOCK;
    }
    return cfg;
  });
};
