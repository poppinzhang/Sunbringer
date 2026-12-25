import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { miniMaxCodeInstaller } from "@t3tools/shared/vendorCliInstall";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

type InstallDirectory = readonly [base: "home" | "LOCALAPPDATA" | "APPDATA", ...segments: string[]];
type Installer = {
  readonly binaryName: string;
  readonly unixUrl: string;
  readonly unixShell?: "sh";
  readonly unixDirectory?: InstallDirectory;
  readonly windowsUrl?: string;
  readonly windowsDirectory?: InstallDirectory;
  readonly directoryOverride?: readonly [variable: string, ...segments: string[]];
  readonly windowsDirectoryOverride?: readonly [variable: string, ...segments: string[]];
};

const installers = new Map<string, Installer>([
  [
    "claudeAgent",
    {
      binaryName: "claude",
      unixUrl: "https://claude.ai/install.sh",
      windowsUrl: "https://claude.ai/install.ps1",
    },
  ],
  [
    "codex",
    {
      binaryName: "codex",
      unixUrl: "https://chatgpt.com/codex/install.sh",
      unixShell: "sh",
      windowsUrl: "https://chatgpt.com/codex/install.ps1",
      windowsDirectory: ["LOCALAPPDATA", "Programs", "OpenAI", "Codex", "bin"],
      directoryOverride: ["CODEX_INSTALL_DIR"],
    },
  ],
  [
    "minimaxCode",
    {
      binaryName: "mcode",
      ...miniMaxCodeInstaller,
      unixDirectory: ["home", ".minimax-code", "bin"],
      windowsDirectory: ["home", ".minimax-code"],
      directoryOverride: ["MCODE_INSTALL_DIR", "bin"],
      windowsDirectoryOverride: ["MCODE_INSTALL_DIR"],
    },
  ],
  [
    "kimiCode",
    {
      binaryName: "kimi",
      unixUrl: "https://code.kimi.com/kimi-code/install.sh",
      unixDirectory: ["home", ".kimi-code", "bin"],
      windowsUrl: "https://code.kimi.com/kimi-code/install.ps1",
      windowsDirectory: ["home", ".kimi-code", "bin"],
      directoryOverride: ["KIMI_INSTALL_DIR", "bin"],
    },
  ],
  [
    "kiro",
    {
      binaryName: "kiro-cli",
      unixUrl: "https://cli.kiro.dev/install",
      windowsUrl: "https://cli.kiro.dev/install.ps1",
      windowsDirectory: ["LOCALAPPDATA", "Kiro-Cli"],
    },
  ],
  [
    "muse",
    {
      binaryName: "muse",
      unixUrl: "https://dev.meta.ai/install.sh",
      windowsUrl: "https://dev.meta.ai/install.ps1",
      windowsDirectory: ["LOCALAPPDATA", "Programs", "muse"],
      directoryOverride: ["MUSE_INSTALL_DIR"],
    },
  ],
  [
    "opencode",
    {
      binaryName: "opencode",
      unixUrl: "https://opencode.ai/v2/install",
      unixDirectory: ["home", ".opencode", "bin"],
      windowsDirectory: ["APPDATA", "npm"],
    },
  ],
  [
    "pi",
    {
      binaryName: "pi",
      unixUrl: "https://pi.dev/install.sh",
      unixShell: "sh",
      unixDirectory: ["home", ".pi", "agent", "bin"],
      windowsUrl: "https://pi.dev/install.ps1",
      windowsDirectory: ["home", ".pi", "agent", "bin"],
      directoryOverride: ["PI_CODING_AGENT_DIR", "bin"],
    },
  ],
  [
    "fx",
    {
      binaryName: "fx",
      unixUrl: "https://fx.sh/setup.sh",
      directoryOverride: ["FX_INSTALL_DIR"],
    },
  ],
]);

interface ProviderCliInstallRecipe {
  readonly binaryName: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly directory: InstallDirectory;
  readonly directoryOverride?: readonly [variable: string, ...segments: string[]];
}

export function getProviderCliInstallRecipe(
  driver: ProviderDriverKind,
  platform: NodeJS.Platform,
  kernelRelease?: string,
): ProviderCliInstallRecipe | null {
  const installer = installers.get(driver);
  if (!installer || !["darwin", "linux", "win32"].includes(platform)) return null;
  if (driver === "fx" && platform === "darwin" && kernelRelease && parseInt(kernelRelease, 10) < 24)
    return null;

  const { binaryName } = installer;
  const directoryOverride =
    platform === "win32"
      ? (installer.windowsDirectoryOverride ?? installer.directoryOverride)
      : installer.directoryOverride;
  const localBin = ["home", ".local", "bin"] as const;
  const options = { binaryName, ...(directoryOverride ? { directoryOverride } : {}) };
  if (platform === "win32") {
    // npm 12 blocks the postinstall that selects OpenCode's Windows executable by default.
    const command = installer.windowsUrl
      ? `Invoke-RestMethod '${installer.windowsUrl}' | Invoke-Expression`
      : driver === "opencode"
        ? "npm.cmd install -g '--allow-scripts=@opencode/cli' '@opencode/cli'; exit $LASTEXITCODE"
        : null;
    if (!command) return null;
    return {
      ...options,
      executable: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference = 'Stop'; ${command}`,
      ],
      directory: installer.windowsDirectory ?? localBin,
    };
  }
  // pipefail propagates a download failure even when the receiving shell gets empty stdin.
  return {
    ...options,
    executable: "bash",
    args: [
      "-o",
      "pipefail",
      "-c",
      `curl -fsSL '${installer.unixUrl}' | ${installer.unixShell ?? "bash"}`,
    ],
    directory: installer.unixDirectory ?? localBin,
  };
}

/** Installers can update a shell profile or the Windows registry without changing this server's PATH. */
export const resolveInstalledProviderCli = Effect.fn("resolveInstalledProviderCli")(function* (
  recipe: ProviderCliInstallRecipe,
  env: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home =
    (platform === "win32" ? env.USERPROFILE : env.HOME) || (yield* HostProcess.HomeDirectory);
  const [base, ...segments] = recipe.directory;
  const root = base === "home" ? home : env[base];
  const defaultDirectory = root ? path.join(root, ...segments) : undefined;
  const [variable, ...overrideSegments] = recipe.directoryOverride ?? [];
  const override = variable ? env[variable] : undefined;
  const directory = override ? path.join(override, ...overrideSegments) : defaultDirectory;
  if (!directory || !path.isAbsolute(directory)) return null;
  return yield* resolveCommandPath(path.join(directory, recipe.binaryName), { env });
});

/** A shell needs these on its PATH to run the CLIs the server runs by path. */
export const installedProviderCliDirectories = Effect.fn("installedProviderCliDirectories")(
  function* (env: NodeJS.ProcessEnv) {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const directories = yield* Effect.forEach(
      [...installers.keys()],
      (driver) =>
        Effect.gen(function* () {
          const recipe = getProviderCliInstallRecipe(ProviderDriverKind.make(driver), platform);
          const executable = recipe ? yield* resolveInstalledProviderCli(recipe, env) : null;
          return executable ? path.dirname(executable) : null;
        }),
      { concurrency: 4 },
    );
    return [...new Set(directories.filter((directory) => directory !== null))];
  },
);

/** Welcome can suggest a CLI without creating a provider session or invoking the executable. */
export const detectInstalledProviderClis = Effect.fn("detectInstalledProviderClis")(function* () {
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const candidates = [...installers].map(([driver, { binaryName }]) => ({ driver, binaryName }));
  candidates.push({ driver: "antigravity", binaryName: "agy" });
  candidates.push({ driver: "deepseekHarness", binaryName: "dsh" });
  const detected = yield* Effect.forEach(
    candidates,
    ({ driver, binaryName }) =>
      Effect.gen(function* () {
        const kind = ProviderDriverKind.make(driver);
        if (yield* resolveCommandPath(binaryName, { env })) return kind;
        const recipe = getProviderCliInstallRecipe(kind, platform);
        return recipe && (yield* resolveInstalledProviderCli(recipe, env)) ? kind : null;
      }),
    { concurrency: 4 },
  );
  return detected.filter((kind) => kind !== null);
});
