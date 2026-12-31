const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

module.exports = function withAndroidLayoutDirection(config) {
  return withAndroidManifest(config, (nextConfig) => {
    AndroidConfig.Manifest.ensureToolsAvailable(nextConfig.modResults);
    // All mobile UI locales are LTR. Expo's default lets the device locale mirror the app before JS loads.
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(nextConfig.modResults);
    application.$["android:supportsRtl"] = "false";
    // A library manifest may say "true", and the merger fails on that conflict without this.
    const replaced = new Set(application.$["tools:replace"]?.split(","));
    replaced.add("android:supportsRtl");
    application.$["tools:replace"] = [...replaced].join(",");
    return nextConfig;
  });
};
