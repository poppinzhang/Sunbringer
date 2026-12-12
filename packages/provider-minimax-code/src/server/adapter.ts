import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Runtime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapterV2,
  AcpProviderCapabilitiesV2,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Errors from "effect-acp/errors";
import { driverKind, permissionMode } from "./acpSupport.ts";

interface Options {
  readonly instanceId: ProviderInstanceId;
  readonly executable: string;
  readonly keyAuthentication: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly observeOptions: NonNullable<AcpAdapterV2Flavor["onSessionConfigurationUpdate"]>;
  readonly observeAuth: (authenticated: boolean) => Effect.Effect<void>;
}
const isRequestError = Schema.is(Errors.AcpRequestError);
const requiresSignIn = (error: unknown) => isRequestError(error) && error.code === -32000;

export function miniMaxFlavor(options: Options): AcpAdapterV2Flavor {
  const base = AcpProviderCapabilitiesV2;
  const onError = (cause: Errors.AcpError) =>
    requiresSignIn(cause) ? options.observeAuth(false) : Effect.void;
  return {
    driver: driverKind,
    runtimeHarness: "MiniMax Code",
    capabilities: {
      ...base,
      sessions: {
        ...base.sessions,
        supportsModelSwitchInSession: true,
        supportsRuntimeModeSwitchInSession: true,
      },
      threads: { ...base.threads, canForkThread: true, canRollbackThread: false },
      tools: { ...base.tools, supportsMcpTools: true },
      planning: { ...base.planning, emitsProposedPlan: true },
      runtimePolicy: { enforcement: "native" },
    },
    mcpOverHttp: true,
    deferMcpTools: "proxy",
    preferResumeSession: true,
    lockSessionModeToPolicy: true,
    sessionModeForPolicy: (policy, modes) =>
      modes?.availableModes.find((mode) => mode.id === policy.interactionMode)?.id,
    applyModelSelection: Effect.fn("MiniMaxCode.applyModelSelection")(function* ({
      runtime,
      modelSelection,
      startResult,
    }) {
      const requested = modelSelection.model.trim();
      if (!requested || requested === "default") return;
      const option = (yield* runtime.getConfigOptions).find((entry) => entry.category === "model");
      if (option?.type === "select") {
        // mcode resolves saved legacy IDs and unambiguous custom aliases against the active catalog.
        const result = yield* runtime.setConfigOption(option.id, requested, {
          allowUnlistedValue: true,
        });
        const selected = result.configOptions?.find((entry) => entry.id === option.id);
        return selected?.type === "select" ? selected.currentValue : requested;
      }
      if (!startResult.sessionSetupResult.models) {
        return yield* Errors.AcpRequestError.invalidParams(
          "This MiniMax Code session offers no models.",
        );
      }
      yield* runtime.setSessionModel(requested);
      return requested;
    }),
    sessionConfigForPolicy: (policy) => [{ id: "permissionMode", value: permissionMode(policy) }],
    ownedModelOptionIds: ["permissionMode"],
    permissionDisposition: (policy, request) =>
      acpPermissionDisposition(policy, request) === "deny" ? "deny" : "ask",
    requiresSignIn: (cause) => !options.keyAuthentication && requiresSignIn(cause),
    onSessionConfigurationUpdate: options.observeOptions,
    makeRuntime: Effect.fn("MiniMaxCode.makeRuntime")(function* ({ processEnvironment, ...input }) {
      const environment = { ...options.environment, ...processEnvironment };
      const runtime = yield* Runtime.make({
        ...input,
        clientCapabilities: { ...input.clientCapabilities, plan: {} },
        spawn: {
          command: options.executable,
          args: ["acp"],
          cwd: input.cwd,
          env: environment,
          extendEnv: false,
        },
        authenticateOnAuthRequired: false,
        resumeMethod: "resume",
        ...(options.keyAuthentication
          ? {
              authenticateEagerly: true,
              authMethodId:
                options.environment.MAVIS_REGION === "en"
                  ? "minimax-code-api-key-global"
                  : "minimax-code-api-key",
            }
          : {}),
      });
      const onStarted = (result: Runtime.AcpSessionRuntimeStartResult) =>
        options
          .observeOptions(
            result.sessionSetupResult.configOptions ?? [],
            undefined,
            result.sessionSetupResult.models,
          )
          .pipe(Effect.asVoid);
      return {
        ...runtime,
        start: (activation) =>
          runtime.start(activation).pipe(Effect.tap(onStarted), Effect.tapError(onError)),
        resumeSession: (id, activation) =>
          runtime
            .resumeSession(id, activation)
            .pipe(Effect.tap(onStarted), Effect.tapError(onError)),
        loadSession: (id, activation) =>
          runtime.loadSession(id, activation).pipe(Effect.tap(onStarted), Effect.tapError(onError)),
        forkSession: (id, activation, meta) =>
          runtime
            .forkSession(id, activation, meta)
            .pipe(Effect.tap(onStarted), Effect.tapError(onError)),
        prompt: (payload, promptOptions) =>
          runtime.prompt(payload, promptOptions).pipe(
            Effect.tap(() => options.observeAuth(true)),
            Effect.tapError(onError),
          ),
      } satisfies Runtime.AcpSessionRuntime["Service"];
    }),
  };
}

export const makeMiniMaxAdapter = Effect.fn("MiniMaxCode.makeAdapter")(function* (
  options: Options,
) {
  const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
  const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: miniMaxFlavor(options),
    selfInvocation: yield* resolveSelfInvocation(),
    nativeLogging: (threadId) =>
      makeNativeLogger({ nativeEventLogger: loggers.native, provider: driverKind, threadId }),
  });
});
