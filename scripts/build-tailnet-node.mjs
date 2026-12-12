// Zero-dependency build for the server tailnet sidecar, including clean release builders.
//   node scripts/build-tailnet-node.mjs [--target <platform-arch>] [--out <path>]
//   node scripts/build-tailnet-node.mjs --test
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const goVersion = "go1.27.5";
const archives = {
  "darwin-arm64": "fc3e42ad253316ca380b8c79650e5949a2070035240bcba14020400eef19d2b0",
  "darwin-amd64": "830cfc7aa9cac957f03908131bee2a0e0e5d5b22f1596e2b5dcdd8740e1ee597",
  "linux-arm64": "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb",
  "linux-amd64": "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91",
  "windows-arm64": "b7e41817ec8dac63a69df507c489b0ea4d958e7fd14fd16e2cf3656b14abf2ef",
  "windows-amd64": "d32fac0b088b92c35df5c230fd5e8a71f3b68c5196c5c53dd349cbcb989e1847",
};
const targets = {
  "darwin-arm64": ["darwin", "arm64"],
  "darwin-x64": ["darwin", "amd64"],
  "linux-arm64": ["linux", "arm64"],
  "linux-x64": ["linux", "amd64"],
  "windows-arm64": ["windows", "arm64"],
  "windows-x64": ["windows", "amd64"],
};
const tags = "-tags=ts_omit_logtail,ts_omit_webclient";

/* oxlint-disable t3code/no-global-process-runtime -- This standalone build bootstrap selects a Go SDK before any workspace packages can load. */
const platform = process.platform;
const arch = process.arch;
/* oxlint-enable t3code/no-global-process-runtime */
const windows = platform === "win32";
const host = `${windows ? "windows" : platform}-${arch === "x64" ? "amd64" : arch}`;

const usage =
  "Usage: node scripts/build-tailnet-node.mjs [--target <platform-arch>] [--out <path>] | --test";
let target = `${windows ? "windows" : platform}-${arch}`;
let out;
let test = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--test") test = true;
  else if (
    (arg === "--target" || arg === "--out") &&
    args[i + 1] &&
    !args[i + 1].startsWith("--")
  ) {
    if (arg === "--target") target = args[++i];
    else out = NodePath.resolve(args[++i]);
  } else throw new Error(`${usage}\nUnexpected argument: ${arg}`);
}
if (test && (out || args.includes("--target"))) throw new Error(usage);
if (!test && !targets[target]) {
  throw new Error(
    `Unsupported target ${target}; expected one of ${Object.keys(targets).join(", ")}`,
  );
}

const cache =
  process.env.XDG_CACHE_HOME?.trim() ||
  process.env.LOCALAPPDATA?.trim() ||
  NodePath.join(NodeOS.homedir(), ...(platform === "darwin" ? ["Library", "Caches"] : [".cache"]));
const toolchains = NodePath.join(cache, "sunbringer", "toolchains");
const goroot = NodePath.join(toolchains, `${goVersion}.${host}`);
const go = NodePath.join(goroot, "bin", windows ? "go.exe" : "go");

if (!NodeFS.existsSync(go)) {
  const digest = archives[host];
  if (!digest) throw new Error(`Unsupported Go build host: ${host}`);
  NodeFS.mkdirSync(toolchains, { recursive: true });
  const stage = NodeFS.mkdtempSync(NodePath.join(toolchains, ".download-"));
  try {
    const archive = `${goVersion}.${host}.${windows ? "zip" : "tar.gz"}`;
    const response = await fetch(`https://go.dev/dl/${archive}`);
    if (!response.ok) throw new Error(`Downloading ${archive} failed with HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== digest) {
      throw new Error(`Checksum mismatch for ${archive}`);
    }
    const file = NodePath.join(stage, archive);
    NodeFS.writeFileSync(file, bytes);
    const tar = windows
      ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
    NodeChildProcess.execFileSync(tar, ["xf", file, "-C", stage], { stdio: "inherit" });
    try {
      NodeFS.renameSync(NodePath.join(stage, "go"), goroot);
    } catch (error) {
      // Another build may have finished the same verified download.
      if (!NodeFS.existsSync(go)) throw error;
    }
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

const cwd = NodeURL.fileURLToPath(new URL("../native/tailnet-node/", import.meta.url));
const env = { ...process.env, GOROOT: goroot, GOTOOLCHAIN: "local", GOWORK: "off" };
const run = (args, extraEnv) =>
  NodeChildProcess.execFileSync(go, args, { cwd, env: { ...env, ...extraEnv }, stdio: "inherit" });

if (test) {
  // The race detector needs cgo and a host C compiler.
  let race = true;
  try {
    const cc = NodeChildProcess.execFileSync(go, ["env", "CC"], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
    NodeChildProcess.execFileSync(cc, ["--version"], { stdio: "ignore" });
  } catch {
    race = false;
  }
  run(["test", "-mod=readonly", tags, ...(race ? ["-race"] : []), "-count=1", "./..."], {
    CGO_ENABLED: race ? "1" : "0",
  });
} else {
  const [goos, goarch] = targets[target];
  const binary = `sunbringer-tailnet${goos === "windows" ? ".exe" : ""}`;
  out ??= NodePath.join(cwd, "dist", target, binary);
  NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
  run(
    [
      "build",
      "-mod=readonly",
      tags,
      "-trimpath",
      "-buildvcs=false",
      "-ldflags=-s -w",
      "-o",
      out,
      ".",
    ],
    { CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
  );
  console.log(out);
}
