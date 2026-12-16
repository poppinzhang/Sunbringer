import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compileModsAsync } from "expo/config-plugins";
import { expect, it } from "vite-plus/test";

import withAndroidUnsignedRelease from "./withAndroidUnsignedRelease.cjs";

async function prebuild(contents: string) {
  const projectRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unsigned-release-"));
  try {
    const gradle = NodePath.join(projectRoot, "android/app/build.gradle");
    NodeFS.mkdirSync(NodePath.dirname(gradle), { recursive: true });
    NodeFS.writeFileSync(gradle, contents);
    const config = withAndroidUnsignedRelease({ name: "Sunbringer", slug: "sunbringer" });
    await compileModsAsync(config, { projectRoot, platforms: ["android"] });
    return NodeFS.readFileSync(gradle, "utf8");
  } finally {
    NodeFS.rmSync(projectRoot, { recursive: true, force: true });
  }
}

const buildTypes = `buildTypes {
    debug {
        signingConfig signingConfigs.debug
    }
    release {
        // Expo defaults to the debug key.
        signingConfig signingConfigs.debug
        minifyEnabled false
    }
}`;

it("keeps debug signing and lets Gradle package an unsigned release", async () => {
  expect(await prebuild(buildTypes)).toBe(
    buildTypes.replace(
      "signingConfigs.debug\n        minifyEnabled",
      "null\n        minifyEnabled",
    ),
  );
});

it("fails when the Expo release signing line moves outside the release block", async () => {
  const changed = buildTypes.replace("release {", "release {\n    }\n    staging {");
  await expect(prebuild(changed)).rejects.toThrow("expected signingConfig signingConfigs.debug");
});
