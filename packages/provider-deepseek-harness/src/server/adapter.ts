import { type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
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
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeepSeekHarnessSettings } from "../settings.ts";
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
  makeDeepSeekHarnessAcpRuntime,
  makeDeepSeekHarnessSessionUpdateNormalizer,
  parseDeepSeekHarnessModelValue,
  withDeepSeekHarnessMcpFallback,
  type DeepSeekHarnessPermissionMode,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";

export { DEEPSEEK_HARNESS_DRIVER_KIND } from "./acpSupport.ts";

const DEFAULT_DEEPSEEK_HARNESS_SETTINGS = Schema.decodeSync(DeepSeekHarnessSettings)({});

/**
 * Capabilities `dsh --profile acp` genuinely supports: in-session model/reasoning switching,
 * HTTP MCP servers, one-shot permission prompts, and start-time native sandbox enforcement.
 * Forking, compaction, plan mode, structured questions, and subagent streams are absent over ACP.
 */
export const DeepSeekHarnessProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
    supportsRuntimeModeSwitchOnResume: false,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    canReadThreadSnapshot: false,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  planning: {
    ...AcpProviderCapabilitiesV2.planning,
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface DeepSeekHarnessAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: DeepSeekHarnessSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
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
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

function makeDeepSeekHarnessAcpAdapterFlavor(
  options: DeepSeekHarnessAdapterV2Options & {
    readonly homeDirectory: string;
    readonly ensurePermissionPatchFile: (
      mode: DeepSeekHarnessPermissionMode,
    ) => Effect.Effect<string, EffectAcpErrors.AcpError>;
  },
): AcpAdapterV2Flavor {
  const baseMakeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) =>
      Effect.gen(function* () {
        const { processEnvironment, ...runtimeInput } = input;
        const mode = deepSeekHarnessPermissionMode(input.runtimePolicy);
        const permissionPatchPath = yield* options.ensurePermissionPatchFile(mode);
        return yield* makeDeepSeekHarnessAcpRuntime({
          ...runtimeInput,
          instanceId: options.instanceId,
          settings: options.settings,
          environment: { ...options.environment, ...processEnvironment },
          homeDirectory: options.homeDirectory,
          permissionPatchPath,
        });
      }));

  const makeRuntime: AcpAdapterV2Flavor["makeRuntime"] = (input) =>
    baseMakeRuntime(input).pipe(
      Effect.map((rawRuntime) => {
        const runtime =
          options.makeRuntime === undefined
            ? rawRuntime
            : withDeepSeekHarnessMcpFallback(
                rawRuntime,
                {
                  mcpServers: input.mcpServers,
                  ...(input.acpMcpServers === undefined
                    ? {}
                    : { acpMcpServers: input.acpMcpServers }),
                  ...(input.httpMcpServers === undefined
                    ? {}
                    : { httpMcpServers: input.httpMcpServers }),
                },
                options.instanceId,
              );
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
    capabilities: DeepSeekHarnessProviderCapabilitiesV2,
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

export const makeDeepSeekHarnessAdapterV2 = Effect.fn("makeDeepSeekHarnessAdapterV2")(function* (
  options: DeepSeekHarnessAdapterV2Options,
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
  return yield* makeAcpAdapterV2({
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

export type DeepSeekHarnessAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export interface DeepSeekHarnessAdapterV2DriverHooks {
  readonly onSessionStarted?: DeepSeekHarnessAdapterV2Options["onSessionStarted"];
  readonly onConfigOptionsUpdated?: DeepSeekHarnessAdapterV2Options["onConfigOptionsUpdated"];
  readonly onTurnCompleted?: DeepSeekHarnessAdapterV2Options["onTurnCompleted"];
  readonly onAuthRequired?: DeepSeekHarnessAdapterV2Options["onAuthRequired"];
}

export const makeDeepSeekHarnessAdapterV2Driver = (
  hooks: DeepSeekHarnessAdapterV2DriverHooks = {},
): ProviderAdapterDriver<DeepSeekHarnessSettings, DeepSeekHarnessAdapterV2DriverEnv> => ({
  driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
  configSchema: DeepSeekHarnessSettings,
  defaultConfig: (): DeepSeekHarnessSettings => DEFAULT_DEEPSEEK_HARNESS_SETTINGS,
  create: Effect.fn("DeepSeekHarnessAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DeepSeekHarnessSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeDeepSeekHarnessAdapterV2({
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
