const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const {
  androidApkAssetName,
  computeAndroidVersionCode,
  findApksigner,
  resolveAndroidSigningConfig,
  verifyApkAbis,
} = require("./android-release.cjs");

const cli = require.resolve("./android-release.cjs");

function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), "android-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Android prereleases increase up to stable, then the next patch starts above stable", () => {
  const code = (version, channel, runNumber) =>
    computeAndroidVersionCode(version, { channel, runNumber });
  assert.equal(code("0.0.0", "nightly", 1), 1);
  assert.equal(code("0.1.10-nightly.20261213.60", "nightly", 60), 11_000_060);
  assert.equal(code("0.1.10-preview.20261213.99998", "preview", 99_998), 11_099_998);
  assert.equal(code("0.1.10", "stable"), 11_099_999);
  assert.equal(code("0.1.11", "nightly", 1), 11_100_001);
  assert.equal(code("2.9.99", "stable"), 2_099_999_999);
});

test("Android version codes reject overflow, invalid channels and run numbers instead of wrapping", () => {
  for (const version of ["2.10.0", "3.0.0", "20.99.99", "21.0.0"]) {
    assert.throws(
      () => computeAndroidVersionCode(version, { channel: "stable" }),
      /exceeds 2100000000.*maximum is 2\.9\.99/,
    );
  }
  for (const version of ["1.100.0", "0.0.100"]) {
    assert.throws(
      () => computeAndroidVersionCode(version, { channel: "stable" }),
      /minor 0\.\.99 and patch 0\.\.99/,
    );
  }
  for (const version of ["1.-1.2", "1.2", "1.2.3.4", "01.2.3"]) {
    assert.throws(
      () => computeAndroidVersionCode(version, { channel: "stable" }),
      /Expected an Android release version/,
    );
  }
  assert.throws(() => computeAndroidVersionCode("1.0.0", { channel: "dev" }), /channel/);
  for (const runNumber of [undefined, "", "1e2", "0x10", [1], -1, 0, 2.5, 99_999, 100_000]) {
    assert.throws(
      () => computeAndroidVersionCode("1.0.0", { channel: "nightly", runNumber }),
      /run number/,
    );
  }
});

test("the metadata CLI emits one safe, versioned APK filename and the workflow run's code", () => {
  const version = "0.1.10-preview.20261213.60";
  assert.equal(
    execFileSync(process.execPath, [cli, "meta", version, "preview", "60"], { encoding: "utf8" }),
    `version_code=11000060\napk_name=Sunbringer-${version}-android.apk\n`,
  );
  assert.equal(androidApkAssetName("0.1.10"), "Sunbringer-0.1.10-android.apk");
  for (const bad of ["", "../1.0.0", "1.2.3-a/../b", "1.2.3-a\\b", "1.2.3-..", "1.2.3\nname=bad"]) {
    assert.throws(() => androidApkAssetName(bad), /version/);
  }
});

const signingEnv = {
  ANDROID_KEYSTORE_BASE64: "  " + Buffer.from("release key").toString("base64") + "\n",
  ANDROID_KEYSTORE_PASSWORD: " store pass ",
  ANDROID_KEY_ALIAS: " release alias ",
  ANDROID_KEY_PASSWORD: "key pass",
};

test("only a completely empty signing configuration uses the debug key", () => {
  assert.deepEqual(resolveAndroidSigningConfig({}), { mode: "debug" });
  assert.deepEqual(
    resolveAndroidSigningConfig({
      ANDROID_KEYSTORE_BASE64: "   ",
      ANDROID_KEYSTORE_PASSWORD: "",
      ANDROID_KEY_ALIAS: "\n",
      ANDROID_KEY_PASSWORD: "",
    }),
    { mode: "debug" },
  );
  assert.deepEqual(resolveAndroidSigningConfig(signingEnv), {
    mode: "release",
    keystoreBytes: Buffer.from("release key"),
    keystorePassword: " store pass ",
    keyAlias: "release alias",
    keyPassword: "key pass",
  });
  for (const badBase64 of ["not-valid-base64!", "abc", "===="]) {
    assert.throws(
      () => resolveAndroidSigningConfig({ ...signingEnv, ANDROID_KEYSTORE_BASE64: badBase64 }),
      /not valid base64/,
    );
  }
  const names = Object.keys(signingEnv);
  for (let mask = 1; mask < 15; mask++) {
    const missing = names.filter((_, index) => mask & (1 << index));
    const env = { ...signingEnv };
    for (const key of missing) env[key] = "";
    assert.throws(() => resolveAndroidSigningConfig(env), {
      message: `Missing Android signing secrets: ${missing.join(", ")}`,
    });
  }
});

test("apksigner comes from the newest complete build-tools installation", (t) => {
  const root = temporaryDirectory(t);
  const binary = (version) => join(root, "build-tools", version, "apksigner");
  mkdirSync(dirname(binary("38.0.0")), { recursive: true });
  assert.throws(() => findApksigner(root), /apksigner/);
  for (const version of ["36.9.0", "36.10.0", "36.10.0-rc1", "latest"]) {
    mkdirSync(dirname(binary(version)));
    writeFileSync(binary(version), "");
  }
  assert.equal(findApksigner(root), binary("36.10.0"));
});

test("an APK must have both ARM architectures and no extra native libraries for other targets", (t) => {
  const cwd = temporaryDirectory(t);
  const apk = join(cwd, "test.apk");
  function add(path) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "");
    execFileSync("zip", ["-q", apk, path], { cwd });
  }
  add("assets/lib/x86/ignored.so");
  add("lib/arm64-v8a/liba.so");
  add("lib/arm64-v8a/libb.so");
  assert.throws(() => verifyApkAbis(apk), /armeabi-v7a/);
  verifyApkAbis(apk, ["arm64-v8a"]);
  add("lib/armeabi-v7a/liba.so");
  verifyApkAbis(apk);
  add("lib/x86_64/liba.so");
  assert.throws(() => verifyApkAbis(apk), /x86_64/);
});

// Run in a child process so permissions and cleanup are checked across the actual signing boundary.
function fakeApksigner() {
  const fs = require("node:fs");
  const assert = require("node:assert/strict");
  const [command, ...args] = process.argv.slice(2);
  assert.ok(!Object.keys(process.env).some((name) => name.startsWith("ANDROID_KEY")));
  if (command === "sign") {
    const flag = (name) => args[args.indexOf(name) + 1];
    const ks = flag("--ks");
    const alias = flag("--ks-key-alias");
    fs.writeFileSync("keystore-path", ks);
    const read = (path) => {
      assert.equal(fs.statSync(path).mode & 0o777, 0o600);
      return fs.readFileSync(path, "utf8");
    };
    const password = (name) => {
      const source = flag(name);
      assert.ok(source.startsWith("file:"));
      return read(source.slice(5));
    };
    const files = [read(ks), password("--ks-pass"), password("--key-pass")];
    if (alias === "androiddebugkey") {
      assert.deepEqual(files, ["debug key", "android", "android"]);
    } else {
      assert.equal(alias, "release alias");
      assert.deepEqual(files, ["release key", " store pass ", "key pass"]);
    }
    fs.copyFileSync(args.at(-1), flag("--out"));
  } else {
    assert.equal(command, "verify");
    assert.deepEqual(args, ["--verbose", "out/signed.apk"]);
    if (fs.readFileSync(args[1], "utf8") !== "valid") process.exit(1);
    fs.writeFileSync("verified", "");
  }
}

function runSigning(t, env, contents) {
  const cwd = temporaryDirectory(t);
  const signer = join(cwd, "build-tools", "36.0.0", "apksigner");
  mkdirSync(dirname(signer), { recursive: true });
  writeFileSync(signer, `#!/usr/bin/env node\n(${fakeApksigner.toString()})();\n`, { mode: 0o755 });
  writeFileSync(join(cwd, "debug.keystore"), "debug key");
  writeFileSync(join(cwd, "input.apk"), contents);
  const summary = join(cwd, "summary");
  const result = spawnSync(
    process.execPath,
    [cli, "sign", "input.apk", "out/signed.apk", "debug.keystore"],
    {
      cwd,
      env: { PATH: process.env.PATH, ANDROID_HOME: cwd, GITHUB_STEP_SUMMARY: summary, ...env },
      encoding: "utf8",
    },
  );
  const keystore = readFileSync(join(cwd, "keystore-path"), "utf8");
  assert.ok(!existsSync(dirname(keystore)));
  return {
    ...result,
    verified: existsSync(join(cwd, "verified")),
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  };
}

test("release signing verifies the APK and reports success without a debug warning", (t) => {
  const result = runSigning(t, signingEnv, "valid");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.verified);
  assert.doesNotMatch(result.stdout, /::warning::/);
  assert.match(result.summary, /release key/);
});

test("debug signing warns in both Actions and the step summary", (t) => {
  const result = runSigning(t, {}, "valid");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.verified);
  assert.match(result.stdout, /::warning::.*debug key/);
  assert.match(result.summary, /debug key/);
});

test("a rejected keystore never prints the alias or retries with debug signing", (t) => {
  const result = runSigning(t, { ...signingEnv, ANDROID_KEY_ALIAS: "missing alias" }, "valid");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /apksigner sign failed/);
  assert.doesNotMatch(result.stdout + result.stderr, /missing alias|store pass|key pass/);
  assert.equal(result.summary, "");
});

test("a failed signature verification cleans up credentials and stops publication", (t) => {
  const result = runSigning(t, signingEnv, "invalid");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /verify --verbose/);
  assert.equal(result.summary, "");
});

test("CLI subcommands reject missing positional arguments with usage guidance", () => {
  for (const args of [["meta"], ["meta", "0.1.10"], ["verify-abis"], ["sign", "in.apk"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Expected meta/);
  }
});
