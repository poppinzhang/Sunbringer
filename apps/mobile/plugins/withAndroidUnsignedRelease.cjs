const { withAppBuildGradle } = require("expo/config-plugins");

module.exports = function withAndroidUnsignedRelease(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    const { contents } = nextConfig.modResults;
    const unsigned = contents.replace(
      /^([ \t]*release\s*\{[^{}]*?^[ \t]*)signingConfig[ \t]+signingConfigs\.debug[ \t]*$/m,
      "$1signingConfig null",
    );
    if (unsigned === contents) {
      throw new Error(
        "withAndroidUnsignedRelease: expected signingConfig signingConfigs.debug in the release block of android/app/build.gradle.",
      );
    }
    nextConfig.modResults.contents = unsigned;
    return nextConfig;
  });
};
