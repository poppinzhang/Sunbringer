import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeepSeekHarnessProviderCapabilities } from "./capabilities.ts";
import type { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_DRIVER_KIND,
  analyzeDeepSeekHarnessModelOptions,
  applyDeepSeekHarnessModelSelection,
  deepSeekHarnessApprovalOptions,
  deepSeekHarnessPermissionDisposition,
  deepSeekHarnessPermissionMode,
  deepSeekHarnessPermissionPatchYaml,
  deepSeekHarnessPromptFailure,
  isDeepSeekHarnessSignInRequiredError,
  buildDeepSeekHarnessAcpSpawnInput,
  makeDeepSeekHarnessSessionUpdateNormalizer,
  parseDeepSeekHarnessModelValue,
  withDeepSeekHarnessMcpFallback,
  type DeepSeekHarnessPermissionMode,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";

export { DeepSeekHarnessProviderCapabilities };
export { DEEPSEEK_HARNESS_DRIVER_KIND } from "./acpSupport.ts";

export interface DeepSeekHarnessAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: DeepSeekHarnessSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
  readonly onSessionStarted?:
    | ((
        configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
      ) => Effect.Effect<void>)
    | undefined;
  readonly onConfigOptionsUpdated?:
    | ((configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption>) => Effect.Effect<void>)
    | undefined;
  readonly onTurnCompleted?: ((provider?: string) => Effect.Effect<void>) | undefined;
  readonly onAuthRequired?: Effect.Effect<void> | undefined;
  /** Replaces the `dsh --profile acp` launch (replay tests). Session setup and fallbacks still apply. */
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

function makeDeepSeekHarnessAcpAdapterFlavor(
  options: DeepSeekHarnessAdapterOptions & {
    readonly homeDirectory: string;
    readonly ensurePermissionPatchFile: (
      mode: DeepSeekHarnessPermissionMode,
    ) => Effect.Effect<string, EffectAcpErrors.AcpError>;
  },
): AcpAdapterFlavor {
  const baseMakeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterRuntimeInput) =>
      Effect.gen(function* () {
        const { processEnvironment, runtimePolicy, ...runtimeInput } = input;
        const mode = deepSeekHarnessPermissionMode(runtimePolicy);
        const permissionPatchPath = yield* options.ensurePermissionPatchFile(mode);
        return yield* AcpSessionRuntime.make({
          ...runtimeInput,
          spawn: buildDeepSeekHarnessAcpSpawnInput({
            settings: options.settings,
            cwd: input.cwd,
            runtimePolicy,
            environment: { ...options.environment, ...processEnvironment },
            homeDirectory: options.homeDirectory,
            permissionPatchPath,
          }),
        });
      }));

  const makeRuntime: AcpAdapterFlavor["makeRuntime"] = (input) =>
    baseMakeRuntime(input).pipe(
      Effect.map((rawRuntime) => {
        const runtime = withDeepSeekHarnessMcpFallback(rawRuntime, input, options.instanceId);
        return {
          ...runtime,
          start: (activationOptions) =>
            runtime.start(activationOptions).pipe(
              Effect.tap((started) =>
                options.onSessionStarted
                  ? options.onSessionStarted(started.sessionSetupResult.configOptions)
                  : Effect.void,
              ),
              Effect.tapError((cause) =>
                options.onAuthRequired && isDeepSeekHarnessSignInRequiredError(cause)
                  ? options.onAuthRequired
                  : Effect.void,
              ),
            ),
          resumeSession: (sessionId, activationOptions) =>
            runtime.resumeSession(sessionId, activationOptions).pipe(
              Effect.tap((resumed) =>
                options.onSessionStarted
                  ? options.onSessionStarted(resumed.sessionSetupResult.configOptions)
                  : Effect.void,
              ),
              Effect.tapError((cause) =>
                options.onAuthRequired && isDeepSeekHarnessSignInRequiredError(cause)
                  ? options.onAuthRequired
                  : Effect.void,
              ),
            ),
          prompt: (payload, promptOptions) =>
            runtime.prompt(payload, promptOptions).pipe(
              Effect.tap((response) =>
                (response.stopReason === "end_turn" || response.stopReason === "max_tokens") &&
                options.onTurnCompleted
                  ? runtime.getConfigOptions.pipe(
                      Effect.flatMap((configOptions) => {
                        const current =
                          analyzeDeepSeekHarnessModelOptions(configOptions).currentValue;
                        const provider =
                          current === undefined
                            ? undefined
                            : parseDeepSeekHarnessModelValue(current)?.[0];
                        return options.onTurnCompleted!(provider);
                      }),
                    )
                  : Effect.void,
              ),
              Effect.tapError((cause) =>
                options.onAuthRequired && isDeepSeekHarnessSignInRequiredError(cause)
                  ? options.onAuthRequired
                  : Effect.void,
              ),
            ),
        };
      }),
    );

  const normalizeSessionUpdate = makeDeepSeekHarnessSessionUpdateNormalizer();

  return {
    driver: DEEPSEEK_HARNESS_DRIVER_KIND,
    runtimeHarness: "DeepSeek Harness",
    capabilities: DeepSeekHarnessProviderCapabilities,
    mcpOverHttp: true,
    deferMcpTools: "proxy",
    makeRuntime,
    normalizeSessionUpdate,
    ...(options.onConfigOptionsUpdated === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions) =>
            options.onConfigOptionsUpdated!(configOptions),
        }),
    applyModelSelection: ({ runtime, modelSelection }) =>
      applyDeepSeekHarnessModelSelection({ runtime, modelSelection }),
    permissionDisposition: deepSeekHarnessPermissionDisposition,
    approvalOptions: deepSeekHarnessApprovalOptions,
    promptFailure: deepSeekHarnessPromptFailure,
    requiresSignIn: isDeepSeekHarnessSignInRequiredError,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeDeepSeekHarnessAdapter = Effect.fn("makeDeepSeekHarnessAdapter")(function* (
  options: DeepSeekHarnessAdapterOptions,
) {
  const homeDirectory = options.homeDirectory ?? (yield* HostProcess.HomeDirectory);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const patchDir = path.join(host.paths.stateDir, "deepseek-harness");
  const ensurePermissionPatchFile = Effect.fn("DeepSeekHarness.ensurePermissionPatchFile")(
    function* (mode: DeepSeekHarnessPermissionMode) {
      const filePath = path.join(patchDir, `permission-${mode}.yml`);
      yield* writeFileStringAtomically({
        filePath,
        contents: deepSeekHarnessPermissionPatchYaml(mode),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      return filePath;
    },
    (effect, mode) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: `Failed to write DeepSeek Harness permission patch for mode "${mode}".`,
              cause,
            }),
        ),
      ),
  );
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeDeepSeekHarnessAcpAdapterFlavor({
      ...options,
      homeDirectory,
      ensurePermissionPatchFile,
    }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type DeepSeekHarnessAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export interface DeepSeekHarnessAdapterDriverHooks {
  readonly onSessionStarted?: DeepSeekHarnessAdapterOptions["onSessionStarted"];
  readonly onConfigOptionsUpdated?: DeepSeekHarnessAdapterOptions["onConfigOptionsUpdated"];
  readonly onTurnCompleted?: DeepSeekHarnessAdapterOptions["onTurnCompleted"];
  readonly onAuthRequired?: DeepSeekHarnessAdapterOptions["onAuthRequired"];
}

export const makeDeepSeekHarnessAdapterDriver = (
  hooks: DeepSeekHarnessAdapterDriverHooks = {},
): ProviderAdapterDriver<DeepSeekHarnessSettings, DeepSeekHarnessAdapterDriverEnv> => ({
  create: Effect.fn("DeepSeekHarnessAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DeepSeekHarnessSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeDeepSeekHarnessAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        homeDirectory,
        selfInvocation,
        ...hooks,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: DEEPSEEK_HARNESS_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: DEEPSEEK_HARNESS_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create DeepSeek Harness ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
