// Zero-dependency bootstrap used by Gradle and Xcode, including clean release builders.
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
/* oxlint-disable t3code/no-global-process-runtime -- This standalone build bootstrap selects a Go SDK before any workspace packages can load. */
const platform = process.platform;
const arch = process.arch;
/* oxlint-enable t3code/no-global-process-runtime */
const windows = platform === "win32";
const host = `${windows ? "windows" : platform}-${arch === "x64" ? "amd64" : arch}`;
const cache =
  process.env.XDG_CACHE_HOME ??
  process.env.LOCALAPPDATA ??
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
    NodeChildProcess.execFileSync("tar", ["xf", file, "-C", stage], { stdio: "inherit" });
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

const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sunbringer-tailnet-tools-"));
const cwd = NodeURL.fileURLToPath(new URL("../go/", import.meta.url));
const env = {
  ...process.env,
  GOROOT: goroot,
  GOTOOLCHAIN: "local",
  GOWORK: "off",
  GOBIN: bin,
  PATH: [bin, NodePath.dirname(go), process.env.PATH].join(NodePath.delimiter),
};
// Xcode exports its device compiler for the whole build phase. gomobile selects a compiler per target.
delete env.CC;
delete env.CXX;
delete env.SDKROOT;
try {
  NodeChildProcess.execFileSync(
    go,
    [
      "install",
      "-mod=readonly",
      "golang.org/x/mobile/cmd/gobind",
      "golang.org/x/mobile/cmd/gomobile",
    ],
    {
      cwd,
      env: { ...env, CGO_ENABLED: "0" },
      stdio: "inherit",
    },
  );
  NodeChildProcess.execFileSync(
    NodePath.join(bin, windows ? "gomobile.exe" : "gomobile"),
    ["bind", "-tags=ts_omit_logtail,ts_omit_webclient", "-trimpath", ...process.argv.slice(2), "."],
    { cwd, env, stdio: "inherit" },
  );
} finally {
  NodeFS.rmSync(bin, { recursive: true, force: true });
}
