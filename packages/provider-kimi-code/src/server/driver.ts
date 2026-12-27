import { TextGenerationError } from "@t3tools/contracts/git";
import {
  type ProviderDriver,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceResolverServices,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { KIMI_CODE_DRIVER_KIND, KimiCodeSettings } from "../settings.ts";
import { KimiCodeProviderCapabilities } from "./capabilities.ts";
import { makeKimiCodeAuth } from "./auth.ts";
import { kimiEnvironment } from "./config.ts";
import { kimiCodeMaintenance } from "./maintenance.ts";
import { makeKimiCodeProvider } from "./status.ts";

const decodeSettings = Schema.decodeSync(KimiCodeSettings);
const unsupported = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Kimi Code does not provide application text generation.",
    }),
  );
const unsupportedTextGeneration: ProviderTextGeneration = {
  generateCommitMessage: () => unsupported("generateCommitMessage"),
  generatePrContent: () => unsupported("generatePrContent"),
  generateBranchName: () => unsupported("generateBranchName"),
  generateThreadTitle: () => unsupported("generateThreadTitle"),
  generateReviewGuide: () => unsupported("generateReviewGuide"),
  generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  generateProjectMemoryEntry: () => unsupported("generateProjectMemoryEntry"),
};
const create = Effect.fn("KimiCodeDriver.create")(
  function* (input: ProviderDriverCreateInput<KimiCodeSettings>) {
    const { instanceId, enabled, displayName, accentColor } = input;
    const home = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const env = yield* kimiEnvironment(input.config, input.environment);
    const settings = {
      ...input.config,
      enabled,
      binaryPath: expandHomePath(input.config.binaryPath || "kimi", home),
    };
    const continuationIdentity = {
      driverKind: KIMI_CODE_DRIVER_KIND,
      continuationKey: "kimiCode:home:" + env.KIMI_CODE_HOME,
    };
    const stamp = withInstanceIdentity({
      instanceId,
      driverKind: KIMI_CODE_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const platform = yield* HostProcess.Platform;
    const exeName = platform === "win32" ? "kimi.exe" : "kimi";
    const nativeBinaries = [
      path.join(home, ".kimi-code", "bin", exeName),
      ...(env.KIMI_INSTALL_DIR?.trim()
        ? [path.join(expandHomePath(env.KIMI_INSTALL_DIR.trim(), home), "bin", exeName)]
        : []),
    ];
    const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
    const maintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(kimiCodeMaintenance(nativeBinaries, platform), {
        binaryPath: settings.binaryPath,
        env,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(Effect.provide(services)),
    );
    const provider = yield* makeKimiCodeProvider(
      settings,
      env,
      stamp,
      maintenance,
      input.usageAccess ?? Effect.succeed(false),
    );
    const auth =
      !enabled || env.KIMI_API_KEY?.trim()
        ? undefined
        : yield* makeKimiCodeAuth({
            instanceId,
            binaryPath: settings.binaryPath,
            env,
            cwd: host.paths.cwd,
            version: provider.version,
            onChanged: provider.onChanged,
          });
    const customModels = settings.customModels
      .map((entry) => (typeof entry === "string" ? entry.trim() : entry.slug.trim()))
      .filter((slug) => slug.length > 0);
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: KIMI_CODE_DRIVER_KIND,
      getCapabilities: () => Effect.succeed(KimiCodeProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeKimiCodeAdapter }) =>
        makeKimiCodeAdapter({
          instanceId,
          binaryPath: settings.binaryPath,
          env,
          customModels,
          hooks: provider,
        }),
    });
    return {
      instanceId,
      enabled,
      displayName,
      accentColor,
      driverKind: KIMI_CODE_DRIVER_KIND,
      continuationIdentity,
      ...(auth ? { auth } : {}),
      snapshot: provider.snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    };
  },
  (effect, input) =>
    Effect.mapError(
      effect,
      (cause) =>
        new ProviderDriverError({
          driver: KIMI_CODE_DRIVER_KIND,
          instanceId: input.instanceId,
          detail: "Could not initialize Kimi Code.",
          cause,
        }),
    ),
);

export type KimiCodeDriverEnv = Exclude<Effect.Services<ReturnType<typeof create>>, Scope.Scope>;
export const KimiCodeDriver: ProviderDriver<KimiCodeSettings, KimiCodeDriverEnv> = {
  driverKind: KIMI_CODE_DRIVER_KIND,
  metadata: { displayName: "Kimi Code", supportsMultipleInstances: true },
  configSchema: KimiCodeSettings,
  defaultConfig: () => decodeSettings({}),
  create,
};
