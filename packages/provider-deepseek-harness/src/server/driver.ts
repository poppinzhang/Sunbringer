import { TextGenerationError } from "@t3tools/contracts/git";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_DEFAULT_MODEL,
  DEEPSEEK_HARNESS_DRIVER_KIND,
  buildDeepSeekHarnessEnvironment,
  resolveDeepSeekHarnessHomePath,
} from "./acpSupport.ts";
import type { DeepSeekHarnessAdapterDriverEnv } from "./adapter.ts";
import { DeepSeekHarnessProviderCapabilities } from "./capabilities.ts";
import { deepSeekHarnessMaintenance } from "./maintenance.ts";
import { makeDeepSeekHarnessProvider } from "./status.ts";

const decodeDeepSeekHarnessSettings = Schema.decodeSync(DeepSeekHarnessSettings);

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "DeepSeek Harness does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
    generateProjectMemoryEntry: () => unsupported("generateProjectMemoryEntry"),
  };
})();

const CachedModelsSchema = Schema.fromJsonString(
  Schema.Struct({
    instanceId: Schema.String,
    driver: Schema.String,
    models: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        isCustom: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);
const decodeCachedModels = Schema.decodeUnknownOption(CachedModelsSchema);

export type DeepSeekHarnessDriverEnv =
  | DeepSeekHarnessAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderHost.ProviderHost
  | ProviderLatestVersions.ProviderLatestVersions;

export const DeepSeekHarnessDriver: ProviderDriver<
  DeepSeekHarnessSettings,
  DeepSeekHarnessDriverEnv
> = {
  driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
  metadata: {
    displayName: "DeepSeek Harness",
    supportsMultipleInstances: true,
  },
  configSchema: DeepSeekHarnessSettings,
  defaultConfig: (): DeepSeekHarnessSettings => decodeDeepSeekHarnessSettings({}),
  create: Effect.fn("DeepSeekHarnessDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const mergedEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies DeepSeekHarnessSettings;
    const dshHome = resolveDeepSeekHarnessHomePath(effectiveConfig, mergedEnv, homeDirectory);
    const processEnv = buildDeepSeekHarnessEnvironment({
      settings: effectiveConfig,
      environment: mergedEnv,
      homeDirectory,
    });
    const continuationIdentity =
      dshHome === undefined
        ? defaultProviderContinuationIdentity({
            driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
            instanceId,
          })
        : {
            driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
            continuationKey: `${DEEPSEEK_HARNESS_DRIVER_KIND}:home:${path.resolve(dshHome)}`,
          };
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(deepSeekHarnessMaintenance, {
        binaryPath: effectiveConfig.binaryPath || "dsh",
        env: processEnv,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    // Avoid duplicating the fallback `default` entry when cached models from a prior session exist.
    const cacheFilePath = path.join(host.paths.providerStatusCacheDir, `${instanceId}.json`);
    const hasCachedModels = yield* fileSystem.readFileString(cacheFilePath).pipe(
      Effect.map((contents) => {
        const decoded = decodeCachedModels(contents);
        return (
          decoded._tag === "Some" &&
          decoded.value.instanceId === instanceId &&
          decoded.value.driver === DEEPSEEK_HARNESS_DRIVER_KIND &&
          decoded.value.models.some(
            (model) => model.isCustom !== true && model.slug !== DEEPSEEK_HARNESS_DEFAULT_MODEL,
          )
        );
      }),
      Effect.orElseSucceed(() => false),
    );

    const provider = yield* makeDeepSeekHarnessProvider(effectiveConfig, {
      environment: processEnv,
      stampIdentity,
      resolveMaintenance,
      enableProviderUpdateChecks: host.settings.get.pipe(
        Effect.map((current) => current.enableProviderUpdateChecks),
        Effect.orElseSucceed(() => true),
      ),
      hasCachedModels,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DEEPSEEK_HARNESS_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the DeepSeek Harness provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DEEPSEEK_HARNESS_DRIVER_KIND,
      getCapabilities: () => Effect.succeed(DeepSeekHarnessProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeDeepSeekHarnessAdapterDriver }) =>
        makeDeepSeekHarnessAdapterDriver({
          onSessionStarted: provider.onSessionStarted,
          onConfigOptionsUpdated: provider.onConfigOptionsUpdated,
          onTurnCompleted: provider.onTurnCompleted,
          onAuthRequired: provider.onAuthRequired(),
        }).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });
    return {
      instanceId,
      driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
