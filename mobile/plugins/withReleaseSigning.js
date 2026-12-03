const { withAppBuildGradle } = require('@expo/config-plugins');

const MARKER = '// ping-release-signing';

// Appended after the generated android {} block. Secrets are read by Gradle at
// build time from <repo>/secrets/release.properties; nothing is inlined here.
const BLOCK = `
${MARKER}
def pingReleaseProps = rootProject.file('../../secrets/release.properties')
if (pingReleaseProps.exists()) {
    def pingProps = new Properties()
    pingReleaseProps.withInputStream { pingProps.load(it) }
    android {
        signingConfigs {
            release {
                storeFile rootProject.file('../../secrets/' + pingProps['storeFile'])
                storePassword pingProps['storePassword']
                keyAlias pingProps['keyAlias']
                keyPassword pingProps['keyPassword']
            }
        }
        buildTypes {
            release {
                signingConfig signingConfigs.release
            }
        }
    }
} else {
    logger.warn('WARNING: secrets/release.properties not found; the release build is signed with the debug key and cannot update an installed release APK.')
}
${MARKER}-end
`;

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(MARKER)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(/\s*$/, '\n') + BLOCK;
    }
    return cfg;
  });
};
