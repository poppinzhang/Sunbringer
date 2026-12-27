import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderAuth,
} from "@t3tools/contracts/server";
import {
  buildServerProvider,
  providerModelsFromSettings,
  spawnAndCollect,
  isCommandMissingCause,
  parseCliVersionResult,
  providerProbeEnvironment,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { miniMaxCodeInstaller } from "@t3tools/shared/vendorCliInstall";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type { MiniMaxCodeSettings } from "../settings.ts";
import { driverKind, supportedRuntimeModes } from "./acpSupport.ts";

export const probeMiniMaxCli = Effect.fn("MiniMaxCode.probeCli")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const installCommand =
    platform === "win32"
      ? `irm ${miniMaxCodeInstaller.windowsUrl} | iex`
      : `curl -fsSL ${miniMaxCodeInstaller.unixUrl} | bash`;
  const env = providerProbeEnvironment(environment);
  delete env.MCODE_PROVIDER_API_KEY;
  const command = yield* resolveSpawnCommand(binaryPath, ["--version"], { env });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(command.command, command.args, {
      env,
      extendEnv: false,
      shell: command.shell,
    }),
  ).pipe(
    Effect.map((result) => ({
      installed: true,
      version: parseCliVersionResult(result),
      message: result.code === 0 ? undefined : "MiniMax Code could not start.",
    })),
    Effect.timeout("10 seconds"),
    Effect.catch((cause) =>
      Effect.succeed({
        installed: false,
        version: null,
        message: isCommandMissingCause(cause)
          ? `Install MiniMax Code with \`${installCommand}\` or set its command in provider settings.`
          : "Could not check the MiniMax Code executable.",
      }),
    ),
  );
});

export const buildMiniMaxStatus = Effect.fn("MiniMaxCode.buildStatus")(function* (
  settings: MiniMaxCodeSettings,
  probe?: {
    installed: boolean;
    version: string | null;
    message?: string | undefined;
    auth: ServerProviderAuth;
    usageLimits?: ServerProvider["usageLimits"];
  },
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return {
    ...buildServerProvider({
      driver: driverKind,
      presentation: {
        displayName: "MiniMax Code",
        supportedRuntimeModes,
        showInteractionModeToggle: true,
        reportsContextWindow: true,
        supportsConversationRollback: false,
      },
      enabled: settings.enabled,
      checkedAt,
      models: miniMaxModels([], settings),
      probe: probe
        ? {
            installed: probe.installed,
            version: probe.version,
            auth: probe.auth,
            ...(probe.message ? { message: probe.message } : {}),
            ...(probe.usageLimits ? { usageLimits: probe.usageLimits } : {}),
            status: probe.message ? "error" : "ready",
          }
        : { installed: false, version: null, status: "warning", auth: { status: "unknown" } },
    }),
    modelsIncomplete: true,
    supportsTextGeneration: false,
  };
});

export function miniMaxModels(
  models: ReadonlyArray<ServerProviderModel>,
  settings: MiniMaxCodeSettings,
) {
  const capabilities = createModelCapabilities({ optionDescriptors: [] });
  return providerModelsFromSettings(
    [
      {
        slug: "default",
        name: "MiniMax Code default",
        isDefault: true,
        isCustom: false,
        capabilities,
      },
      ...models,
    ],
    settings.customModels,
    capabilities,
  );
}
