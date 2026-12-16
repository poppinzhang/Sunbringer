const { execFileSync, spawnSync } = require("node:child_process");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

function parseVersion(version) {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(
      version,
    );
  if (!match) {
    throw new Error(
      "Expected an Android release version such as 0.1.10 or 0.1.10-nightly.20261213.60.",
    );
  }
  return match.slice(1).map(Number);
}

function computeAndroidVersionCode(version, { channel, runNumber }) {
  const [major, minor, patch] = parseVersion(version);
  if (minor > 99 || patch > 99) {
    throw new Error(
      "Android version requires minor 0..99 and patch 0..99 (bump minor after X.Y.99).",
    );
  }
  // Reserve the last slot for stable. Wrapping a workflow run number would prevent upgrades.
  const base = (major * 10_000 + minor * 100 + patch) * 100_000;
  if (base + 99_999 > 2_100_000_000) {
    throw new Error(
      "Android version code exceeds 2100000000. With 100000 slots per version the maximum is 2.9.99.",
    );
  }
  if (channel === "stable") return base + 99_999;
  if (channel !== "nightly" && channel !== "preview") {
    throw new Error("Expected a stable, nightly or preview release channel.");
  }
  const slot =
    typeof runNumber === "string" && /^[1-9]\d*$/.test(runNumber) ? Number(runNumber) : runNumber;
  if (!Number.isInteger(slot) || slot < 1 || slot > 99_998) {
    throw new Error("Android prereleases require a workflow run number from 1 to 99998.");
  }
  return base + slot;
}

function androidApkAssetName(version) {
  parseVersion(version);
  return `Sunbringer-${version}-android.apk`;
}

function decodeKeystoreBase64(value) {
  const normalized = value.replace(/\s+/g, "");
  if (
    !normalized ||
    normalized.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized)
  ) {
    throw new Error("ANDROID_KEYSTORE_BASE64 is not valid base64.");
  }
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length === 0) {
    throw new Error("ANDROID_KEYSTORE_BASE64 decoded to an empty keystore.");
  }
  return bytes;
}

function resolveAndroidSigningConfig(env) {
  const values = {
    ANDROID_KEYSTORE_BASE64: env.ANDROID_KEYSTORE_BASE64?.trim(),
    ANDROID_KEYSTORE_PASSWORD: env.ANDROID_KEYSTORE_PASSWORD,
    ANDROID_KEY_ALIAS: env.ANDROID_KEY_ALIAS?.trim(),
    ANDROID_KEY_PASSWORD: env.ANDROID_KEY_PASSWORD,
  };
  const missing = Object.keys(values).filter((key) => !values[key]);
  if (missing.length === 4) return { mode: "debug" };
  if (missing.length) throw new Error(`Missing Android signing secrets: ${missing.join(", ")}`);
  return {
    mode: "release",
    keystoreBytes: decodeKeystoreBase64(values.ANDROID_KEYSTORE_BASE64),
    keystorePassword: values.ANDROID_KEYSTORE_PASSWORD,
    keyAlias: values.ANDROID_KEY_ALIAS,
    keyPassword: values.ANDROID_KEY_PASSWORD,
  };
}

function findApksigner(androidHome) {
  if (!androidHome) throw new Error("ANDROID_HOME must point to the Android SDK.");
  const tools = join(androidHome, "build-tools");
  const versions = readdirSync(tools)
    .filter((name) => /^\d+\.\d+\.\d+(?:-rc\d+)?$/.test(name))
    .sort((a, b) => {
      const [left, leftRc = Infinity] = a.split("-rc");
      const [right, rightRc = Infinity] = b.split("-rc");
      return right.localeCompare(left, "en", { numeric: true }) || rightRc - leftRc;
    });
  for (const version of versions) {
    const signer = join(tools, version, "apksigner");
    if (existsSync(signer)) return signer;
  }
  throw new Error(`Could not find apksigner under ${tools}.`);
}

function verifyApkAbis(apkPath, expectedAbis = ["arm64-v8a", "armeabi-v7a"]) {
  const entries = execFileSync("unzip", ["-Z1", apkPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const actual = new Set(
    Array.from(entries.matchAll(/^lib\/([^/\n]+)\/.+$/gm), (match) => match[1]),
  );
  if (actual.size !== expectedAbis.length || expectedAbis.some((abi) => !actual.has(abi))) {
    throw new Error(
      `Expected APK ABIs ${expectedAbis.join(", ")}. Found ${[...actual].join(", ") || "none"}.`,
    );
  }
}

function signApk({ inputApk, outputApk, debugKeystore, androidHome, env }) {
  const config = resolveAndroidSigningConfig(env);
  const signer = findApksigner(androidHome);
  const directory = mkdtempSync(join(tmpdir(), "sunbringer-sign-"));
  try {
    const writePrivate = (name, data) => {
      const path = join(directory, name);
      writeFileSync(path, data, { mode: 0o600 });
      return path;
    };
    const release = config.mode === "release";
    const keystore = writePrivate(
      "android.keystore",
      release ? config.keystoreBytes : readFileSync(debugKeystore),
    );
    const ksPass = writePrivate("store.pass", release ? config.keystorePassword : "android");
    const keyPass = writePrivate("key.pass", release ? config.keyPassword : "android");
    const signerEnv = { PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME };
    mkdirSync(dirname(outputApk), { recursive: true });
    // Both the failing command line and apksigner diagnostics can contain the private key alias.
    const signed = spawnSync(
      signer,
      [
        "sign",
        "--ks",
        keystore,
        "--ks-key-alias",
        release ? config.keyAlias : "androiddebugkey",
        "--ks-pass",
        `file:${ksPass}`,
        "--key-pass",
        `file:${keyPass}`,
        "--out",
        outputApk,
        inputApk,
      ],
      { env: signerEnv },
    );
    if (signed.error) {
      throw new Error(`Failed to execute apksigner: ${signed.error.message}`);
    }
    if (signed.status !== 0) {
      throw new Error(
        `apksigner sign failed. Check the ${config.mode} keystore, alias and passwords.`,
      );
    }
    execFileSync(signer, ["verify", "--verbose", outputApk], { env: signerEnv, stdio: "inherit" });
    return { mode: config.mode };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const USAGE =
  "Expected meta <version> <channel> [runNumber], verify-abis <apk>, or sign <inputApk> <outputApk> <debugKeystore>.";

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "meta") {
    const [version, channel, runNumber] = args;
    if (!version || !channel) throw new Error(USAGE);
    console.log(`version_code=${computeAndroidVersionCode(version, { channel, runNumber })}`);
    console.log(`apk_name=${androidApkAssetName(version)}`);
  } else if (command === "verify-abis") {
    if (!args[0]) throw new Error(USAGE);
    verifyApkAbis(args[0]);
  } else if (command === "sign") {
    const [inputApk, outputApk, debugKeystore] = args;
    if (!inputApk || !outputApk || !debugKeystore) throw new Error(USAGE);
    const { mode } = signApk({
      inputApk,
      outputApk,
      debugKeystore,
      androidHome: process.env.ANDROID_HOME,
      env: process.env,
    });
    const message =
      mode === "debug"
        ? "Android APK signed with the public debug key because all four Android signing secrets are unset. Do not trust it as a release signature."
        : "Android APK signed and verified with the release key.";
    if (mode === "debug") console.log(`::warning::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    }
  } else {
    throw new Error(USAGE);
  }
}

module.exports = {
  computeAndroidVersionCode,
  androidApkAssetName,
  resolveAndroidSigningConfig,
  findApksigner,
  verifyApkAbis,
  signApk,
};
