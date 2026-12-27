import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderAuth,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_ACCOUNT_PROVIDER,
  DEEPSEEK_HARNESS_DEFAULT_MODEL,
  DEEPSEEK_HARNESS_OFFICIAL_PROVIDER,
  DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
  DEEPSEEK_HARNESS_SUPPORTED_RUNTIME_MODES,
  DEEPSEEK_HARNESS_USAGE_URL,
  analyzeDeepSeekHarnessModelOptions,
  normalizeDeepSeekHarnessConfigOptions,
  parseDeepSeekHarnessCliVersion,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";

const DEEPSEEK_HARNESS_DISPLAY_NAME = "DeepSeek Harness";
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const EMPTY_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const DEEPSEEK_HARNESS_PRESENTATION = {
  displayName: DEEPSEEK_HARNESS_DISPLAY_NAME,
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  supportedRuntimeModes: DEEPSEEK_HARNESS_SUPPORTED_RUNTIME_MODES,
} as const;

const DEEPSEEK_HARNESS_EXTERNAL_USAGE = {
  label: "DeepSeek usage",
  url: DEEPSEEK_HARNESS_USAGE_URL,
} as const;

const DEEPSEEK_HARNESS_FALLBACK_DEFAULT_MODEL: ServerProviderModel = {
  slug: DEEPSEEK_HARNESS_DEFAULT_MODEL,
  name: "DeepSeek Harness default",
  isCustom: false,
  isDefault: true,
  capabilities: EMPTY_MODEL_CAPABILITIES,
};

const AUTH_UNCHECKED_MESSAGE =
  "DeepSeek Harness is installed. Sign-in status is verified when a turn completes.";

function makeDeepSeekHarnessUsageLimits(checkedAt: string): ServerProviderUsageLimits {
  return {
    ...makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message:
        "Usage is billed by DeepSeek against your platform balance rather than in-app subscription windows. Check your balance on DeepSeek Platform.",
    }),
    externalUsage: DEEPSEEK_HARNESS_EXTERNAL_USAGE,
  };
}

function unknownAuthFromEnvironment(environment: NodeJS.ProcessEnv): ServerProviderAuth {
  if (environment.DEEPSEEK_API_KEY?.trim()) {
    return { status: "unknown", type: "api_key", label: "DeepSeek API key" };
  }
  return { status: "unknown" };
}

function authenticatedAuthForProvider(
  provider: string | undefined,
  environment: NodeJS.ProcessEnv,
): ServerProviderAuth {
  if (provider === DEEPSEEK_HARNESS_OFFICIAL_PROVIDER) {
    return { status: "authenticated", type: "api_key", label: "DeepSeek API key" };
  }
  if (provider === DEEPSEEK_HARNESS_ACCOUNT_PROVIDER) {
    return { status: "authenticated", type: "account", label: "DeepSeek Account" };
  }
  if (environment.DEEPSEEK_API_KEY?.trim()) {
    return { status: "authenticated", type: "api_key", label: "DeepSeek API key" };
  }
  return { status: "authenticated", label: DEEPSEEK_HARNESS_DISPLAY_NAME };
}

export type DeepSeekHarnessModelOptionDescriptors = ReadonlyMap<
  string,
  ReadonlyArray<ProviderOptionDescriptor>
>;

export function buildDeepSeekHarnessModelsFromSession(input: {
  readonly configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined;
  readonly customModels: DeepSeekHarnessSettings["customModels"];
  readonly rememberedDescriptors?: DeepSeekHarnessModelOptionDescriptors;
}): {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hasRealCatalog: boolean;
  readonly discoveredProviders: ReadonlyArray<string>;
} {
  const normalized = normalizeDeepSeekHarnessConfigOptions(input.configOptions);
  const analysis = analyzeDeepSeekHarnessModelOptions(normalized);
  if (!analysis.hasRealCatalog) {
    return {
      models: [],
      hasRealCatalog: false,
      discoveredProviders: [],
    };
  }

  const currentDescriptors = acpProviderOptionDescriptors({
    configOptions: normalized,
    modeState: undefined,
  });
  const multipleGroups = analysis.discoveredProviders.length > 1;
  const seenNamesByGroup = new Map<string, Set<string>>();

  const builtInModels: ServerProviderModel[] = analysis.discoveredModels.map((choice) => {
    const groupKey = multipleGroups ? choice.groupName : "";
    let seenNames = seenNamesByGroup.get(groupKey);
    if (seenNames === undefined) {
      seenNames = new Set();
      seenNamesByGroup.set(groupKey, seenNames);
    }
    const name = seenNames.has(choice.name) ? `${choice.name} (${choice.modelId})` : choice.name;
    seenNames.add(choice.name);

    const descriptors =
      choice.value === analysis.currentValue
        ? currentDescriptors
        : (input.rememberedDescriptors?.get(choice.value) ??
          // Built-in DeepSeek models share the same reasoning-effort selector, so reuse it until selected.
          (choice.provider === DEEPSEEK_HARNESS_OFFICIAL_PROVIDER ||
          choice.provider === DEEPSEEK_HARNESS_ACCOUNT_PROVIDER
            ? currentDescriptors
            : []));

    return {
      slug: choice.value,
      name,
      isCustom: false,
      ...(multipleGroups ? { subProvider: choice.groupName } : {}),
      ...(choice.value === analysis.preferredDefaultValue
        ? { isDefault: true, aliases: [DEEPSEEK_HARNESS_DEFAULT_MODEL] }
        : {}),
      capabilities: createModelCapabilities({ optionDescriptors: descriptors }),
    };
  });

  return {
    models: providerModelsFromSettings(builtInModels, input.customModels, EMPTY_MODEL_CAPABILITIES),
    hasRealCatalog: true,
    discoveredProviders: analysis.discoveredProviders,
  };
}

export interface DeepSeekHarnessCliProbeResult {
  readonly installed: boolean;
  readonly version: string | null;
  readonly errorMessage?: string;
}

/**
 * Passive availability check: runs only `dsh --version`. Never starts `dsh --profile acp`
 * or `session/new` (which would create empty session records) and never reads `.credentials.yaml`.
 */
const probeDeepSeekHarnessCli = Effect.fn("probeDeepSeekHarnessCli")(function* (
  settings: Pick<DeepSeekHarnessSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<DeepSeekHarnessCliProbeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const binaryPath = settings.binaryPath.trim() || "dsh";
  const timeoutMs = resolveProviderProbeTimeoutMs(
    "deepseek_harness",
    VERSION_PROBE_TIMEOUT_MS,
    environment,
  );
  const probeEnv = providerProbeEnvironment(environment);
  const versionResult = yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(binaryPath, ["--version"], {
      env: probeEnv,
      extendEnv: false,
      shell: false,
    }),
  ).pipe(Effect.timeoutOption(timeoutMs), Effect.result);

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return {
      installed: false,
      version: null,
      errorMessage: missing
        ? "DeepSeek Harness (`dsh`) is not installed. Install `@deepseek-ai/dsh` (requires Node.js 24.9+) or set its command in provider settings."
        : `Failed to run \`${binaryPath} --version\`.`,
    };
  }

  if (Option.isNone(versionResult.success)) {
    return {
      installed: false,
      version: null,
      errorMessage: `Failed to run \`${binaryPath} --version\`.`,
    };
  }

  const commandResult = versionResult.success.value;
  if (commandResult.code !== 0) {
    return {
      installed: true,
      version: null,
      errorMessage: "DeepSeek Harness (`dsh`) is installed but failed to run.",
    };
  }

  return {
    installed: true,
    version: parseCliVersionResult(commandResult, parseDeepSeekHarnessCliVersion),
  };
});

export const checkDeepSeekHarnessProviderStatus = Effect.fn("checkDeepSeekHarnessProviderStatus")(
  function* (
    settings: DeepSeekHarnessSettings,
    environment: NodeJS.ProcessEnv,
    options?: {
      readonly hasCachedModels?: boolean;
    },
  ): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const fallbackModels =
      options?.hasCachedModels === true
        ? []
        : providerModelsFromSettings(
            [DEEPSEEK_HARNESS_FALLBACK_DEFAULT_MODEL],
            settings.customModels,
            EMPTY_MODEL_CAPABILITIES,
          );

    if (!settings.enabled) {
      return {
        ...buildServerProvider({
          presentation: DEEPSEEK_HARNESS_PRESENTATION,
          enabled: false,
          checkedAt,
          models: fallbackModels,
          probe: {
            installed: false,
            version: null,
            status: "warning",
            auth: { status: "unknown" },
            message: "DeepSeek Harness is disabled in Sunbringer settings.",
          },
        }),
        supportsTextGeneration: false,
      };
    }

    const cli = yield* probeDeepSeekHarnessCli(settings, environment);
    if (cli.errorMessage !== undefined) {
      return {
        ...buildServerProvider({
          presentation: DEEPSEEK_HARNESS_PRESENTATION,
          enabled: true,
          checkedAt,
          models: fallbackModels,
          probe: {
            installed: cli.installed,
            version: cli.version,
            status: "error",
            auth: unknownAuthFromEnvironment(environment),
            message: cli.errorMessage,
          },
        }),
        supportsTextGeneration: false,
      };
    }

    return {
      ...buildServerProvider({
        presentation: DEEPSEEK_HARNESS_PRESENTATION,
        enabled: true,
        checkedAt,
        models: fallbackModels,
        probe: {
          installed: true,
          version: cli.version,
          status: "ready",
          auth: unknownAuthFromEnvironment(environment),
          message: AUTH_UNCHECKED_MESSAGE,
          usageLimits: makeDeepSeekHarnessUsageLimits(checkedAt),
        },
      }),
      supportsTextGeneration: false,
    };
  },
);

interface DeepSeekHarnessProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
}

export interface DeepSeekHarnessProviderOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => ServerProvider;
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly enableProviderUpdateChecks: Effect.Effect<boolean>;
  readonly hasCachedModels?: boolean;
}

export const makeDeepSeekHarnessProvider = Effect.fn("makeDeepSeekHarnessProvider")(function* (
  settings: DeepSeekHarnessSettings,
  options: DeepSeekHarnessProviderOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const fallbackModels = providerModelsFromSettings(
    [DEEPSEEK_HARNESS_FALLBACK_DEFAULT_MODEL],
    settings.customModels,
    EMPTY_MODEL_CAPABILITIES,
  );
  const passiveModels = options.hasCachedModels === true ? [] : fallbackModels;
  const initialCheckedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft: ServerProviderDraft = {
    ...buildServerProvider({
      presentation: DEEPSEEK_HARNESS_PRESENTATION,
      enabled: settings.enabled,
      checkedAt: initialCheckedAt,
      models: passiveModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: unknownAuthFromEnvironment(options.environment),
        message: settings.enabled
          ? "Checking DeepSeek Harness availability."
          : "DeepSeek Harness is disabled in Sunbringer settings.",
      },
    }),
    supportsTextGeneration: false,
  };

  const stateRef = yield* SubscriptionRef.make<DeepSeekHarnessProviderState>({
    draft: initialDraft,
    authRevision: 0,
  });
  const descriptorsByModel = new Map<string, ReadonlyArray<ProviderOptionDescriptor>>();

  const recordModelDescriptors = (
    configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
  ) => {
    const normalized = normalizeDeepSeekHarnessConfigOptions(configOptions);
    const analysis = analyzeDeepSeekHarnessModelOptions(normalized);
    if (!analysis.hasRealCatalog || analysis.currentValue === undefined) return;
    if (!analysis.discoveredModels.some((entry) => entry.value === analysis.currentValue)) return;
    const descriptors = acpProviderOptionDescriptors({
      configOptions: normalized,
      modeState: undefined,
    });
    descriptorsByModel.set(analysis.currentValue, descriptors);
  };

  const enrichWithVersionAdvisory = Effect.fn("DeepSeekHarnessProvider.enrichWithVersionAdvisory")(
    function* (snapshot: ServerProvider) {
      const [maintenanceCapabilities, enableProviderUpdateChecks] = yield* Effect.all([
        options.resolveMaintenance(),
        options.enableProviderUpdateChecks,
      ]);
      return yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
        enableProviderUpdateChecks,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
      );
    },
  );

  const getSnapshot = SubscriptionRef.get(stateRef).pipe(
    Effect.map((state) => options.stampIdentity(state.draft)),
  );

  const checkProvider = Effect.fn("DeepSeekHarnessProvider.checkProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(stateRef);
    const cli = yield* probeDeepSeekHarnessCli(settings, options.environment).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const deferFailure = cli.errorMessage !== undefined && (yield* DeferringFailedCheck);

    const applyCheck = (state: DeepSeekHarnessProviderState): DeepSeekHarnessProviderState => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      if (cli.errorMessage !== undefined) {
        return {
          ...state,
          draft: {
            ...draft,
            installed: cli.installed,
            version: cli.version,
            status: "error",
            checkedAt,
            message: cli.errorMessage,
            ...(!cli.installed ? { usageLimits: undefined } : {}),
          },
        };
      }
      // Only a turn can verify sign-in, and pickers offer ready providers only. So an installed
      // `dsh` is ready, and a check clears an earlier sign-in failure: the user may have signed
      // in since, and a provider left in warning could never run the turn that proves it.
      const authenticated = draft.auth.status === "authenticated";
      return {
        ...state,
        draft: {
          ...draft,
          installed: true,
          version: cli.version ?? draft.version,
          status: "ready",
          auth: authenticated ? draft.auth : unknownAuthFromEnvironment(options.environment),
          checkedAt,
          usageLimits: makeDeepSeekHarnessUsageLimits(checkedAt),
          ...(authenticated ? {} : { message: AUTH_UNCHECKED_MESSAGE }),
        },
      };
    };

    const next = yield* SubscriptionRef.modifySome(stateRef, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    return options.stampIdentity(next.draft);
  });

  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: options.resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    awaitEnrichmentOnRefresh: true,
    enrichSnapshot: Effect.fn("DeepSeekHarnessProvider.enrichSnapshot")(function* ({
      snapshot: currentSnapshot,
      publishSnapshot,
      signalEnriched,
    }) {
      yield* enrichWithVersionAdvisory(currentSnapshot).pipe(Effect.flatMap(publishSnapshot));
      yield* signalEnriched;
      yield* SubscriptionRef.changes(stateRef).pipe(
        Stream.runForEach((state) =>
          enrichWithVersionAdvisory(options.stampIdentity(state.draft)).pipe(
            Effect.flatMap(publishSnapshot),
          ),
        ),
      );
    }),
  });

  // `dsh` falls back to its bundled catalog when `/models` returns 401, so advertised models
  // populate the picker only and never prove authentication until a model turn completes.
  const observeConfigOptions = Effect.fn("DeepSeekHarnessProvider.observeConfigOptions")(function* (
    configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
  ) {
    if (!settings.enabled) return;
    recordModelDescriptors(configOptions);
    const catalog = buildDeepSeekHarnessModelsFromSession({
      configOptions,
      customModels: settings.customModels,
      rememberedDescriptors: descriptorsByModel,
    });
    if (!catalog.hasRealCatalog) return;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.updateSome(stateRef, (state) => {
      const nextDraft: ServerProviderDraft = {
        ...state.draft,
        installed: true,
        checkedAt,
        models: catalog.models,
        usageLimits: state.draft.usageLimits ?? makeDeepSeekHarnessUsageLimits(checkedAt),
      };
      if (state.draft.installed && Equal.equals(state.draft.models, nextDraft.models)) {
        return Option.none();
      }
      return Option.some({
        ...state,
        draft: nextDraft,
      });
    });
  });

  const onTurnCompleted = Effect.fn("DeepSeekHarnessProvider.onTurnCompleted")(function* (
    provider?: string,
  ) {
    if (!settings.enabled) return;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const auth = authenticatedAuthForProvider(provider, options.environment);
    yield* SubscriptionRef.updateSome(stateRef, (state) => {
      if (
        state.draft.status === "ready" &&
        state.draft.message === undefined &&
        Equal.equals(state.draft.auth, auth)
      ) {
        return Option.none();
      }
      const { message: _previousMessage, ...draft } = state.draft;
      return Option.some({
        authRevision: state.authRevision + 1,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          auth,
          checkedAt,
          usageLimits: draft.usageLimits ?? makeDeepSeekHarnessUsageLimits(checkedAt),
        },
      });
    });
  });

  const onAuthRequired = Effect.fn("DeepSeekHarnessProvider.onAuthRequired")(function* () {
    if (!settings.enabled) return;
    descriptorsByModel.clear();
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(stateRef, (state) => ({
      authRevision: state.authRevision + 1,
      draft: {
        ...state.draft,
        installed: true,
        status: "warning" as const,
        auth: { status: "unauthenticated" as const },
        message: DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
        checkedAt,
        models: fallbackModels,
      },
    }));
  });

  return {
    snapshot: managed,
    onSessionStarted: (
      configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
    ) => observeConfigOptions(configOptions),
    onConfigOptionsUpdated: (configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption>) =>
      observeConfigOptions(configOptions),
    onTurnCompleted,
    onAuthRequired,
  };
});
