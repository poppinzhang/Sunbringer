import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as Acp from "effect-acp/compat";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import { KIMI_CODE_DRIVER_KIND, type KimiCodeSettings } from "../settings.ts";
import {
  KIMI_SIGN_IN_MESSAGE,
  KIMI_SUPPORTED_RUNTIME_MODES,
  modelsFromSession,
} from "./acpSupport.ts";
import {
  API_KEY_MODEL,
  kimiRuntimeConfig,
  configuredModels,
  readKimiConfig,
  type KimiEnvironment,
} from "./config.ts";
import {
  checkKimiAccount,
  hasExhaustedKimiUsageWindow,
  kimiCodeUsageLimitResetAt,
  passiveKimiAccount,
  type KimiAccountProfile,
} from "./usageLimits.ts";

const fallback = [
  {
    slug: "default",
    name: "Kimi Code default",
    isCustom: false,
    capabilities: { optionDescriptors: [] },
  },
];
const probeVersion = Effect.fn("KimiCode.probeVersion")(function* (
  binary: string,
  env: KimiEnvironment,
) {
  const probeEnv = providerProbeEnvironment(env);
  const command = yield* resolveSpawnCommand(binary, ["--version"], { env: probeEnv });
  return yield* spawnAndCollect(
    binary,
    ChildProcess.make(command.command, command.args, {
      env: probeEnv,
      extendEnv: false,
      shell: command.shell,
      stdin: "ignore",
    }),
  ).pipe(Effect.timeout(resolveProviderProbeTimeoutMs("kimi_code", 10_000, env)), Effect.result);
});

interface SessionState {
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly authRequired?: boolean;
}
export const makeKimiCodeProvider = Effect.fn("KimiCode.makeProvider")(function* (
  settings: KimiCodeSettings,
  env: KimiEnvironment,
  stamp: (draft: ServerProviderDraft) => ServerProvider,
  resolveMaintenance: ManagedServerProvider["resolveMaintenance"],
  usageAccess: Effect.Effect<boolean> = Effect.succeed(false),
) {
  const services = yield* Effect.context<
    | Effect.Services<ReturnType<typeof checkKimiAccount> | ReturnType<typeof probeVersion>>
    | ProviderLatestVersions.ProviderLatestVersions
    | HttpClient.HttpClient
  >();
  const host = yield* ProviderHost.ProviderHost;
  const scope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const session = yield* SubscriptionRef.make<SessionState>({});
  let limits: ServerProviderUsageLimits | undefined;
  let lastProfile: KimiAccountProfile | undefined;
  const cacheAccount = (probed: {
    readonly auth: ProviderProbeResult["auth"];
    readonly usageLimits: ServerProviderUsageLimits | undefined;
    readonly profileResolved?: boolean;
  }) => {
    if (probed.auth.status === "unauthenticated") {
      limits = undefined;
      lastProfile = undefined;
      return;
    }
    if (probed.usageLimits?.needsUsageAccess) {
      limits = probed.usageLimits;
      lastProfile = undefined;
      return;
    }
    const switched =
      limits?.credentialFingerprint !== undefined &&
      probed.usageLimits?.credentialFingerprint !== undefined &&
      limits.credentialFingerprint !== probed.usageLimits.credentialFingerprint;
    if (probed.profileResolved) {
      lastProfile = {
        auth: probed.auth,
        ...(probed.usageLimits?.credentialFingerprint
          ? { credentialFingerprint: probed.usageLimits.credentialFingerprint }
          : {}),
      };
    } else if (switched) {
      lastProfile = undefined;
    }
    limits = switched
      ? probed.usageLimits
      : resolveUsageLimitsAfterProbe({ published: limits, probed: probed.usageLimits });
  };
  let defaultModel: string | undefined;
  let version: string | null = null;
  let diskModels: ReadonlyArray<ServerProviderModel> = fallback;
  let revision = 0;

  const present = (probe: ProviderProbeResult, checkedAt: string) =>
    stamp({
      ...buildServerProvider({
        driver: KIMI_CODE_DRIVER_KIND,
        presentation: {
          displayName: "Kimi Code",
          showInteractionModeToggle: false,
          supportedRuntimeModes: [...KIMI_SUPPORTED_RUNTIME_MODES],
        },
        enabled: settings.enabled,
        checkedAt,
        models: providerModelsFromSettings(diskModels, settings.customModels, {
          optionDescriptors: [],
        }),
        probe,
      }),
      supportsTextGeneration: false,
      ...(diskModels === fallback ? { modelsIncomplete: true } : {}),
      setup: {
        canInstall: false,
        canAuthenticate: !env.KIMI_API_KEY?.trim(),
      },
    });
  const initial = Effect.map(DateTime.now, (now) =>
    present(
      {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: settings.enabled
          ? "Checking Kimi Code availability."
          : "Kimi Code is disabled in Sunbringer settings.",
      },
      DateTime.formatIso(now),
    ),
  );
  const account = Effect.fn("KimiCode.readAccount")(
    function* () {
      const { config, slot } = yield* readKimiConfig(env);
      const allowed = yield* usageAccess;
      const account = allowed
        ? yield* checkKimiAccount(env, slot, version, lastProfile)
        : yield* passiveKimiAccount(env, slot);
      return { config, slot, account };
    },
    Effect.provide(services),
    Effect.result,
  );
  const check = Effect.fn("KimiCode.checkProvider")(function* () {
    if (!settings.enabled) return yield* initial;
    const before = revision;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const cli = yield* probeVersion(settings.binaryPath, env).pipe(Effect.provide(services));
    if (Result.isFailure(cli) || cli.success.code !== 0) {
      const missing = Result.isFailure(cli) && isCommandMissingCause(cli.failure);
      return present(
        {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: missing
            ? "Install Kimi Code or set its binary path in provider settings."
            : "Could not run the Kimi Code version check.",
        },
        checkedAt,
      );
    }
    version = parseCliVersionResult(cli.success);
    const read = yield* account();
    if (Result.isFailure(read))
      return present(
        {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unknown" },
          message: "Could not read the Kimi Code configuration. Check the instance home directory.",
        },
        checkedAt,
      );
    const {
      account: { auth, usageLimits: probedLimits },
      config,
      slot,
    } = read.success;
    const runtime = kimiRuntimeConfig(env, config, slot);
    defaultModel = runtime.defaultModel;
    const configured = configuredModels(config).filter(
      (model) => !runtime.allowedModels || runtime.allowedModels.has(model.slug),
    );
    const models =
      defaultModel === API_KEY_MODEL
        ? [
            {
              slug: API_KEY_MODEL,
              name: runtime.env.KIMI_MODEL_NAME || API_KEY_MODEL,
              isCustom: false,
              isDefault: true,
              capabilities: { optionDescriptors: [] },
            },
            ...configured.map((model) => ({ ...model, isDefault: false })),
          ]
        : configured;
    const nextModels = models.length ? models : fallback;
    let nextLimits = probedLimits;
    if (revision === before) {
      cacheAccount(read.success.account);
      nextLimits = limits;
      if (
        session.value.authRequired ||
        !Equal.equals(diskModels, nextModels) ||
        auth.status === "unauthenticated"
      )
        yield* SubscriptionRef.set(session, {});
      diskModels = nextModels;
    }
    return present(
      {
        installed: true,
        version,
        status: auth.status === "authenticated" ? "ready" : "warning",
        auth,
        ...(auth.status === "unauthenticated" ? { message: KIMI_SIGN_IN_MESSAGE } : {}),
        ...(nextLimits ? { usageLimits: nextLimits } : {}),
      },
      checkedAt,
    );
  });

  const managed = yield* makeManagedServerProvider({
    resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => initial,
    checkProvider: check(),
    checkUsageLimits: Effect.gen(function* () {
      const before = revision;
      const read = yield* account();
      if (Result.isFailure(read) || before !== revision) return undefined;
      const result = read.success.account;
      if (result.auth.status === "unauthenticated")
        yield* SubscriptionRef.set(session, { authRequired: true });
      else if (
        result.auth.type === "oauth" &&
        result.auth.status === "authenticated" &&
        session.value.authRequired
      )
        yield* SubscriptionRef.update(session, (current) => ({ ...current, authRequired: false }));
      cacheAccount(result);
      return { auth: result.auth, usageLimits: limits };
    }),
    recoverUsageOnInterval: true,
    enrichSnapshot: Effect.fn("KimiCode.enrichSnapshot")(function* ({ snapshot, publishSnapshot }) {
      const enableProviderUpdateChecks = yield* host.settings.get.pipe(
        Effect.map((s) => s.enableProviderUpdateChecks),
        Effect.orElseSucceed(() => false),
      );
      yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, yield* resolveMaintenance(), {
        enableProviderUpdateChecks,
      }).pipe(Effect.provide(services), Effect.flatMap(publishSnapshot));
    }),
  });
  const merge = (base: ServerProvider, live: SessionState): ServerProvider => {
    if (!base.enabled || !base.installed) return base;
    if (live.authRequired)
      return {
        ...base,
        status: "warning",
        auth: { status: "unauthenticated", canLogout: false },
        usageLimits: undefined,
        message: env.KIMI_API_KEY?.trim()
          ? "Kimi rejected the configured API key. Update it in provider settings."
          : KIMI_SIGN_IN_MESSAGE,
      };
    return live.models
      ? {
          ...base,
          modelsIncomplete: false,
          models: providerModelsFromSettings(live.models, settings.customModels, {
            optionDescriptors: [],
          }),
        }
      : base;
  };
  const observe = Effect.fn("KimiCode.observeConfigOptions")(function* (
    options: ReadonlyArray<Acp.SessionConfigOption>,
  ) {
    yield* SubscriptionRef.updateSome(session, (current) => {
      const previous = current.models ?? diskModels;
      const models = modelsFromSession(options, previous);
      return models.length && !Equal.equals(models, previous)
        ? Option.some({ ...current, models })
        : Option.none();
    });
  });
  const snapshot: ManagedServerProvider = {
    ...managed,
    getSnapshot: managed.getSnapshot.pipe(Effect.map((base) => merge(base, session.value))),
    refresh: managed.refresh.pipe(Effect.map((base) => merge(base, session.value))),
    streamChanges: Stream.zipLatestWith(
      managed.streamChanges,
      SubscriptionRef.changes(session),
      merge,
    ),
  };
  return {
    snapshot,
    version: Effect.sync(() => version),
    onSessionStarted: observe,
    onConfigOptionsUpdated: observe,
    getDefaultModel: () => defaultModel,
    getResetAt: () => kimiCodeUsageLimitResetAt(limits, clock.currentTimeMillisUnsafe()),
    hasExhaustedWindow: () => hasExhaustedKimiUsageWindow(limits, clock.currentTimeMillisUnsafe()),
    onAuthRequired: Effect.suspend(() => {
      revision++;
      limits = undefined;
      lastProfile = undefined;
      return SubscriptionRef.set(session, { authRequired: true });
    }),
    onChanged: Effect.suspend(() => {
      revision++;
      limits = undefined;
      lastProfile = undefined;
      return SubscriptionRef.set(session, {}).pipe(Effect.andThen(snapshot.refresh), Effect.asVoid);
    }),
    onTurnCompleted: managed.refreshUsage!().pipe(
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    ),
    onTurnRateOrApiError: managed.refreshUsage!({ fresh: true }).pipe(
      Effect.timeout("2 seconds"),
      Effect.ignore,
    ),
  };
});
