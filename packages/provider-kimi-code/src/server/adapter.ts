import type { OrchestrationV2ProviderCapabilities, ProviderInstanceId } from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as AcpErrors from "effect-acp/errors";
import type * as Acp from "effect-acp/compat";
import * as Effect from "effect/Effect";
import { KIMI_CODE_DRIVER_KIND } from "../settings.ts";
import {
  isRateOrApiFailure,
  kimiModelId,
  kimiPromptFailure,
  kimiSessionModeForRuntimeMode,
  requiresSignIn,
} from "./acpSupport.ts";
import { readKimiConfig, kimiRuntimeConfig, type KimiEnvironment } from "./config.ts";

// Kimi's session/fork keeps the source thread's cwd and MCP servers, so disable native fork
// and let orchestration use portable context handoff instead.
const KimiCodeProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
    supportsRuntimeModeSwitchOnResume: true,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;

interface KimiHooks {
  onSessionStarted: (options: ReadonlyArray<Acp.SessionConfigOption>) => Effect.Effect<void>;
  onConfigOptionsUpdated: (options: ReadonlyArray<Acp.SessionConfigOption>) => Effect.Effect<void>;
  onTurnCompleted: Effect.Effect<void>;
  onTurnRateOrApiError?: Effect.Effect<void>;
  onAuthRequired: Effect.Effect<void>;
  getResetAt: () => string | undefined;
  hasExhaustedWindow?: () => boolean;
  getDefaultModel: () => string | undefined;
}

function withoutForkCapability(
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
): AcpSessionRuntime.AcpSessionRuntimeStartResult {
  const sessionCapabilities = started.initializeResult.agentCapabilities?.sessionCapabilities;
  if (sessionCapabilities?.fork == null) return started;
  const { fork: _omitFork, ...restSessionCapabilities } = sessionCapabilities;
  return {
    ...started,
    initializeResult: {
      ...started.initializeResult,
      agentCapabilities: {
        ...started.initializeResult.agentCapabilities,
        sessionCapabilities: restSessionCapabilities,
      },
    },
  };
}

export const makeKimiCodeAdapterV2 = Effect.fn("KimiCode.makeAdapter")(function* (input: {
  instanceId: ProviderInstanceId;
  binaryPath: string;
  env: KimiEnvironment;
  customModels?: ReadonlyArray<string>;
  hooks: KimiHooks;
}) {
  const { hooks } = input;
  const configServices =
    yield* Effect.context<Effect.Services<ReturnType<typeof readKimiConfig>>>();
  const native = yield* makeAcpNativeLoggerFactory();
  const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
  const flavor: AcpAdapterV2Flavor = {
    driver: KIMI_CODE_DRIVER_KIND,
    runtimeHarness: "Kimi Code",
    capabilities: KimiCodeProviderCapabilitiesV2,
    mcpOverHttp: true,
    deferMcpTools: "proxy",
    preferResumeSession: true,
    ...(input.customModels && input.customModels.length > 0
      ? { customModels: input.customModels }
      : {}),
    sessionModeForPolicy: (policy) => kimiSessionModeForRuntimeMode(policy.runtimeMode),
    lockSessionModeToPolicy: true,
    ownedModelOptionIds: ["mode", "model", ACP_SESSION_MODE_OPTION_ID],
    permissionDisposition: () => "ask",
    resolveModelId: (selection) => kimiModelId(selection.model, hooks.getDefaultModel()),
    requiresSignIn,
    promptFailure: (cause) =>
      kimiPromptFailure(cause, {
        resetAt: hooks.getResetAt(),
        hasExhaustedWindow: hooks.hasExhaustedWindow?.() ?? false,
      }),
    onSessionConfigurationUpdate: hooks.onConfigOptionsUpdated,
    makeRuntime: Effect.fn("KimiCode.makeRuntime")(function* ({ processEnvironment, ...options }) {
      const { env, allowedModels, defaultModel } = input.env.KIMI_API_KEY?.trim()
        ? yield* readKimiConfig(input.env).pipe(
            Effect.provide(configServices),
            Effect.map(({ config, slot }) => kimiRuntimeConfig(input.env, config, slot)),
            Effect.mapError(
              (cause) =>
                new AcpErrors.AcpTransportError({
                  detail: "Could not read Kimi Code configuration",
                  cause,
                }),
            ),
          )
        : { env: input.env, allowedModels: undefined, defaultModel: undefined };
      const runtime = yield* AcpSessionRuntime.make({
        ...options,
        resumeMethod: "resume",
        clientInfo: { ...options.clientInfo, name: "sunbringer" },
        spawn: {
          command: input.binaryPath,
          args: ["acp"],
          cwd: options.cwd,
          env: { ...env, ...processEnvironment },
          extendEnv: false,
        },
      });
      const onError = (e: unknown) => {
        if (requiresSignIn(e)) return hooks.onAuthRequired;
        if (isRateOrApiFailure(e) && hooks.onTurnRateOrApiError) return hooks.onTurnRateOrApiError;
        return Effect.void;
      };
      const getConfigOptions = allowedModels
        ? runtime.getConfigOptions.pipe(
            Effect.map((options) =>
              options.map((option) =>
                option.category === "model" && option.type === "select"
                  ? {
                      ...option,
                      options: flattenSelectChoices(option.options).filter((choice) =>
                        allowedModels.has(choice.value),
                      ),
                    }
                  : option,
              ),
            ),
          )
        : runtime.getConfigOptions;
      const onStarted = Effect.gen(function* () {
        const options = yield* getConfigOptions;
        const model = options.find((o) => o.category === "model");
        // A resumed conversation can still point at a subscription from before the key was set.
        if (
          allowedModels &&
          defaultModel &&
          model?.type === "select" &&
          !allowedModels.has(model.currentValue)
        )
          yield* runtime.setConfigOption(model.id, defaultModel);
        yield* hooks.onSessionStarted(yield* getConfigOptions);
      });
      const activated = (effect: ReturnType<typeof runtime.start>) =>
        effect.pipe(
          Effect.map(withoutForkCapability),
          Effect.tap(() => onStarted),
          Effect.tapError(onError),
        );
      return {
        ...runtime,
        getConfigOptions,
        start: (...args) => activated(runtime.start(...args)),
        loadSession: (...args) => activated(runtime.loadSession(...args)),
        resumeSession: (...args) => activated(runtime.resumeSession(...args)),
        prompt: (payload, options) =>
          runtime.prompt(payload, options).pipe(
            Effect.tap(() => hooks.onTurnCompleted),
            Effect.tapError(onError),
          ),
      };
    }),
  };
  return yield* makeAcpAdapterV2({
    instanceId: input.instanceId,
    flavor,
    selfInvocation: yield* resolveSelfInvocation(),
    nativeLogging: (threadId) =>
      native({ nativeEventLogger: loggers.native, provider: KIMI_CODE_DRIVER_KIND, threadId }),
  });
});
