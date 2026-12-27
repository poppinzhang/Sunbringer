import type {
  ProviderInstanceId,
  ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderAuth,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  buildServerProvider,
  providerModelsFromSettings,
  resolveProviderProbeTimeoutMs,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  makeUnavailableUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpClient from "effect/http/HttpClient";
import { GLM_ZCODE_DRIVER_KIND, type GlmZcodeSettings } from "../settings.ts";
import { makeGlmZcodeAuth } from "./auth.ts";
import {
  GlmZcodeRequestTimeoutMs,
  instanceApiKey,
  makeGlmZcodeCredentials,
  sha256Hex,
} from "./credentials.ts";
import { makeGlmZcodePatManager } from "./pat.ts";
import {
  buildGlmZcodeProcessEnv,
  fallbackGlmZcodeModels,
  probeExternalZcodeLoginHint,
  resolveGlmZcodeRuntime,
  writePersonalProviderConfig,
} from "./runtime.ts";
import {
  consumeGlmZcodeResetCredit,
  glmZcodeUsageLimitResetAt,
  probeGlmZcodeQuota,
  probeGlmZcodeResetCredits,
} from "./usageLimits.ts";

const signIn = "Sign in to a personal GLM Coding Plan or add a Coding Plan API key.";
interface Account {
  auth: ServerProviderAuth;
  usageLimits?: ServerProviderUsageLimits;
  message?: string;
}
interface Live {
  models?: readonly ServerProviderModel[];
  authRequired?: boolean;
}
export const makeGlmZcodeProvider = Effect.fn("GlmZcode.makeProvider")(function* (input: {
  settings: GlmZcodeSettings;
  instanceId: ProviderInstanceId;
  environment: ResolvedProviderInstanceEnvironment;
  stamp: (draft: ServerProviderDraft) => ServerProvider;
  resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
}) {
  const { settings, environment, instanceId } = input;
  const host = yield* ProviderHost;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const clock = yield* Clock.Clock;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | Digest.Digest | HttpClient.HttpClient
  >();
  const instanceDir = path.join(host.paths.stateDir, "providers", "glm-zcode", instanceId);
  const dataDir = settings.homePath
    ? path.resolve(settings.homePath.replace(/^~(?=[/\\]|$)/, home))
    : instanceDir;
  const personalConfigPath = path.join(instanceDir, "personal", "provider_config.json");
  const instanceEnv = yield* mergeProviderInstanceEnvironment(environment, {});
  const env = yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment);
  const runtime = resolveGlmZcodeRuntime(settings, env, instanceEnv).pipe(Effect.provide(services));
  const override = instanceApiKey(environment, (yield* HostProcess.Platform) === "win32");
  const credentials = yield* makeGlmZcodeCredentials(instanceId);
  const activeAuth = override ? Effect.succeed(override) : credentials.get;
  const patManager = yield* makeGlmZcodePatManager(credentials);
  const prepareProcess = credentials
    .withLock(
      Effect.gen(function* () {
        const resolved = yield* runtime;
        const auth = yield* activeAuth;
        if (!resolved || !auth)
          return yield* new ProviderSetupError({
            instanceId,
            operation: "session",
            detail: resolved
              ? signIn
              : "Install ZCode Desktop or set its command in provider settings.",
          });
        yield* writePersonalProviderConfig(personalConfigPath, auth).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "session",
                detail: "Could not prepare the private GLM ZCode configuration.",
                cause,
              }),
          ),
        );
        return {
          runtime: resolved,
          auth,
          env: yield* buildGlmZcodeProcessEnv({
            runtime: resolved,
            dataDir,
            personalConfigPath,
            environment,
          }),
        };
      }),
    )
    .pipe(Effect.provide(services));
  const live = yield* SubscriptionRef.make<Live>({});
  let revision = 0;
  let limits: ServerProviderUsageLimits | undefined;
  const signedOut = (stored: boolean, message = signIn): Account => ({
    auth: { status: "unauthenticated", canLogout: stored && !override },
    message,
  });
  const readAccount = Effect.fn("GlmZcode.readAccount")(function* (): Effect.fn.Return<
    Account,
    never,
    HttpClient.HttpClient | Digest.Digest | FileSystem.FileSystem | Path.Path
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const failed = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    const read = yield* activeAuth.pipe(Effect.result);
    if (Result.isFailure(read))
      return {
        auth: { status: "unknown" },
        usageLimits: failed,
        message: "Could not read the saved GLM ZCode sign-in.",
      };
    const auth = read.success;
    if (!auth)
      return signedOut(
        false,
        (yield* probeExternalZcodeLoginHint())
          ? "A ZCode Desktop sign-in was found. Sign in here to connect this Sunbringer instance."
          : signIn,
      );
    const fingerprint = yield* sha256Hex(
      auth.mode === "api-key" ? auth.family + ":" + auth.apiKey : auth.sessionRevision,
    );
    const authenticated: ServerProviderAuth = {
      status: "authenticated",
      type: auth.mode === "oauth" ? "oauth" : "apiKey",
      label: auth.family === "zai" ? "Z.ai Coding Plan" : "BigModel Coding Plan",
      canLogout: !override,
      ...(auth.mode === "oauth" && auth.user.email ? { email: auth.user.email } : {}),
    };
    const quota = (patOrApiKey: string) => probeGlmZcodeQuota({ family: auth.family, patOrApiKey });
    let result;
    let resetCredits: ServerProviderUsageLimits["resetCredits"];
    if (auth.mode === "oauth") {
      const r = yield* patManager.resolve(auth, { passive: true }).pipe(Effect.result);
      if (Result.isFailure(r)) {
        if (r.failure.status === 401 || r.failure.status === 403 || r.failure.reason === "disabled")
          return signedOut(true);
        return {
          auth: authenticated,
          usageLimits: { ...failed, credentialFingerprint: fingerprint },
        };
      }
      result = yield* quota(r.success.apiKey);
      if (result.status === "unauthenticated") {
        const retry = yield* patManager
          .resolve(auth, {
            expectedAccountScope: r.success.accountScope,
            rejectedProjectTokenFingerprint: yield* sha256Hex(r.success.apiKey),
            passive: true,
          })
          .pipe(Effect.result);
        if (Result.isSuccess(retry)) {
          result = yield* quota(retry.success.apiKey);
          if (result.status === "authenticated")
            resetCredits = yield* probeGlmZcodeResetCredits({
              zcodeJwtToken: auth.zcodeJwtToken,
              businessToken: retry.success.businessToken,
            });
        } else if (
          retry.failure.reason === "network" ||
          retry.failure.reason === "timeout" ||
          (retry.failure.status ?? 0) >= 500
        )
          return {
            auth: authenticated,
            usageLimits: { ...failed, credentialFingerprint: fingerprint },
          };
      } else if (result.status === "authenticated")
        resetCredits = yield* probeGlmZcodeResetCredits({
          zcodeJwtToken: auth.zcodeJwtToken,
          businessToken: r.success.businessToken,
        });
    } else result = yield* quota(auth.apiKey);
    if (result.status === "unauthenticated")
      return signedOut(
        true,
        override
          ? "GLM ZCode rejected the configured API key. Update it in provider settings."
          : signIn,
      );
    return {
      auth: { ...authenticated, ...(result.planLabel ? { label: result.planLabel } : {}) },
      usageLimits: {
        ...result.usageLimits,
        credentialFingerprint: fingerprint,
        ...(resetCredits ? { resetCredits } : {}),
      },
    };
  }, Effect.provide(services));
  const present = (
    probe: ProviderProbeResult,
    checkedAt: string,
    models: readonly ServerProviderModel[] = fallbackGlmZcodeModels,
  ) =>
    input.stamp({
      ...buildServerProvider({
        driver: GLM_ZCODE_DRIVER_KIND,
        presentation: {
          displayName: "GLM ZCode",
          showInteractionModeToggle: true,
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        },
        enabled: settings.enabled,
        checkedAt,
        models: providerModelsFromSettings(models, settings.customModels, {
          optionDescriptors: [],
        }),
        probe,
      }),
      supportsTextGeneration: false,
      setup: {
        canInstall: false,
        canAuthenticate: settings.enabled && probe.installed && !override,
        documentationUrl: "https://zcode.z.ai/",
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
          ? "Checking GLM ZCode availability."
          : "GLM ZCode is disabled in provider settings.",
      },
      DateTime.formatIso(now),
    ),
  );
  const observe = Effect.fn("GlmZcode.observeAccount")(function* () {
    const before = revision;
    const account = yield* readAccount().pipe(
      Effect.provideService(
        GlmZcodeRequestTimeoutMs,
        resolveProviderProbeTimeoutMs(
          GLM_ZCODE_DRIVER_KIND,
          GlmZcodeRequestTimeoutMs.defaultValue(),
          env,
        ),
      ),
    );
    if (before !== revision) return undefined;
    limits = resolveUsageLimitsAfterProbe({ published: limits, probed: account.usageLimits });
    if (
      account.auth.status === "unauthenticated" ||
      (live.value.authRequired &&
        account.auth.status === "authenticated" &&
        !account.usageLimits?.unavailable)
    )
      yield* SubscriptionRef.update(live, (s) => ({
        ...s,
        authRequired: account.auth.status === "unauthenticated",
      }));
    return account;
  });
  let installed = false;
  const check = Effect.gen(function* () {
    if (!settings.enabled) return yield* initial;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const resolved = yield* runtime;
    installed = resolved !== undefined;
    if (!resolved)
      return present(
        {
          installed: false,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: "Install ZCode Desktop or set its command in provider settings.",
        },
        checkedAt,
      );
    const account = (yield* observe()) ?? {
      auth: { status: "unknown" as const },
      message: "GLM ZCode sign-in changed. Checking the current account.",
    };
    return present(
      {
        installed: true,
        version: resolved.version,
        status: account.auth.status === "authenticated" ? "ready" : "warning",
        ...account,
      },
      checkedAt,
      resolved.models,
    );
  });
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: input.resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => initial,
    checkProvider: check,
    checkUsageLimits: Effect.gen(function* () {
      if (!settings.enabled || !installed) return undefined;
      const account = yield* observe();
      return account ? { usageLimits: account.usageLimits, auth: account.auth } : undefined;
    }),
    recoverUsageOnInterval: true,
  });
  const merge = (snapshot: ServerProvider, state: Live): ServerProvider => {
    if (!snapshot.enabled || !snapshot.installed) return snapshot;
    const withModels = state.models?.length
      ? {
          ...snapshot,
          models: providerModelsFromSettings(state.models, settings.customModels, {
            optionDescriptors: [],
          }),
        }
      : snapshot;
    if (state.authRequired && withModels.auth.status !== "unauthenticated")
      return {
        ...withModels,
        status: "warning",
        auth: { status: "unauthenticated", canLogout: !override },
        message: signIn,
        usageLimits: undefined,
      };
    return withModels;
  };
  const snapshot: ManagedServerProvider = {
    ...managed,
    getSnapshot: managed.getSnapshot.pipe(Effect.map((s) => merge(s, live.value))),
    refresh: managed.refresh.pipe(Effect.map((s) => merge(s, live.value))),
    streamChanges: Stream.zipLatestWith(
      managed.streamChanges,
      SubscriptionRef.changes(live),
      merge,
    ),
  };
  const onChanged = Effect.suspend(() => {
    revision++;
    limits = undefined;
    return SubscriptionRef.set(live, {}).pipe(Effect.andThen(snapshot.refresh), Effect.asVoid);
  });
  const auth =
    settings.enabled && !override
      ? yield* makeGlmZcodeAuth({
          instanceId,
          credentials,
          patManager,
          personalConfigPath,
          onChanged,
        })
      : undefined;
  let pendingReset: { revision: string; creditId: string; key: string } | undefined;
  const resetLock = yield* Semaphore.make(1);
  const consumeResetCredit = Effect.fn("GlmZcode.providerReset")(
    function* (creditId: string | undefined) {
      const rejected = new ProviderDriverError({
        instanceId,
        driver: GLM_ZCODE_DRIVER_KIND,
        detail: "Could not confirm the GLM ZCode reset. Refresh usage and try again.",
      });
      const current = yield* activeAuth.pipe(Effect.mapError(() => rejected));
      if (!settings.enabled || current?.mode !== "oauth") return yield* rejected;
      if (!creditId) return yield* rejected;
      if (creditId !== "five_hour" && creditId !== "seven_day") return yield* rejected;
      const id = creditId;
      const p = yield* patManager
        .resolve(current, { passive: true })
        .pipe(Effect.mapError(() => rejected));
      const outcome = yield* credentials.withLock(
        Effect.gen(function* () {
          const before = yield* credentials.get.pipe(Effect.mapError(() => rejected));
          if (before?.mode !== "oauth" || before.sessionRevision !== current.sessionRevision)
            return yield* rejected;
          if (pendingReset?.revision !== current.sessionRevision || pendingReset.creditId !== id)
            pendingReset = {
              revision: current.sessionRevision,
              creditId: id,
              key: yield* random.uuidV4(),
            };
          const outcome = yield* consumeGlmZcodeResetCredit({
            creditId: id,
            idempotencyKey: pendingReset.key,
            zcodeJwtToken: current.zcodeJwtToken,
            businessToken: p.businessToken,
          }).pipe(Effect.mapError(() => rejected));
          pendingReset = undefined;
          return outcome;
        }),
      );
      yield* managed.refreshUsage!({ fresh: true }).pipe(Effect.ignore);
      return outcome;
    },
    Effect.provide(services),
    resetLock.withPermit,
  );
  return {
    snapshot,
    runtime,
    activeAuth,
    auth,
    prepareProcess,
    patManager,
    consumeResetCredit,
    getLimits: () => limits,
    refreshLimits: managed.refreshUsage!({ fresh: true }).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.orElseSucceed(() => undefined),
      Effect.map(() => limits),
    ),
    getResetAt: () => glmZcodeUsageLimitResetAt(limits, clock.currentTimeMillisUnsafe()),
    onCatalogUpdated: (models: readonly ServerProviderModel[]) =>
      models.length && !Equal.equals(live.value.models, models)
        ? SubscriptionRef.update(live, (s) => ({ ...s, models }))
        : Effect.void,
    onAuthRequired: Effect.suspend(() => {
      revision++;
      limits = undefined;
      return SubscriptionRef.update(live, (s) => ({ ...s, authRequired: true }));
    }),
    onChanged,
    onTurnCompleted: managed.refreshUsage!().pipe(
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    ),
  };
});
