import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    SUNBRINGER_ANDROID_VERSION_CODE: process.env.SUNBRINGER_ANDROID_VERSION_CODE,
    SUNBRINGER_ANDROID_UNSIGNED_RELEASE: process.env.SUNBRINGER_ANDROID_UNSIGNED_RELEASE,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  versionCode?: string,
  unsignedRelease?: string,
) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("SUNBRINGER_ANDROID_VERSION_CODE", versionCode);
  vi.stubEnv("SUNBRINGER_ANDROID_UNSIGNED_RELEASE", unsignedRelease);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.sunbringer.app"],
  ["development", "com.sunbringer.app.dev"],
  ["preview", "com.sunbringer.app.preview"],
  ["production", "com.sunbringer.app"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.name).toBe("Sunbringer");
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.android).not.toHaveProperty("versionCode");
  expect(config.plugins).not.toContain("./plugins/withAndroidUnsignedRelease.cjs");
});

it.each(["1", "11000060", "2100000000"])(
  "sets the numeric Android version code for %j",
  async (value) => {
    const config = await loadConfig("production", value);
    expect(config.android?.versionCode).toBe(Number(value));
  },
);

it.each(["", "0", "-1", "01", "1.5", "+1", "1e3", " 1", "1 ", "2100000001"])(
  "rejects SUNBRINGER_ANDROID_VERSION_CODE=%j",
  async (value) => {
    await expect(loadConfig("production", value)).rejects.toThrow(
      "SUNBRINGER_ANDROID_VERSION_CODE",
    );
  },
);

it("disables Gradle release signing only for SUNBRINGER_ANDROID_UNSIGNED_RELEASE=1", async () => {
  const plugin = "./plugins/withAndroidUnsignedRelease.cjs";
  expect((await loadConfig("production", undefined, "true")).plugins).not.toContain(plugin);
  expect((await loadConfig("production", undefined, "1")).plugins).toContain(plugin);
});
