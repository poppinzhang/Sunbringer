import { TextGenerationError } from "@t3tools/contracts/git";
import type { ServerProviderModel, ServerProvider } from "@t3tools/contracts/server";
import {
  type ProviderDriver,
  type ProviderDriverCreateInput,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeTerminalLoginAuth } from "@t3tools/provider-core/server/terminalLogin";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { MiniMaxCodeSettings } from "../settings.ts";
import { driverKind, sessionModels } from "./acpSupport.ts";
import { MiniMaxCodeProviderCapabilities } from "./capabilities.ts";
import { readAccountState, miniMaxAccount } from "./auth.ts";
import { buildMiniMaxStatus, miniMaxModels, probeMiniMaxCli } from "./status.ts";
import { makeMiniMaxQuotaProbe } from "./usageLimits.ts";

const unsupported = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "MiniMax Code does not provide application text generation.",
    }),
  );
const textGeneration: ProviderTextGeneration = {
  generateCommitMessage: () => unsupported("generateCommitMessage"),
  generatePrContent: () => unsupported("generatePrContent"),
  generateBranchName: () => unsupported("generateBranchName"),
  generateThreadTitle: () => unsupported("generateThreadTitle"),
  generateReviewGuide: () => unsupported("generateReviewGuide"),
  generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  generateProjectMemoryEntry: () => unsupported("generateProjectMemoryEntry"),
};

const create = Effect.fn("MiniMaxCodeDriver.create")(
  function* (input: ProviderDriverCreateInput<MiniMaxCodeSettings>) {
    const { instanceId, displayName, accentColor, enabled, config } = input;
    const host = yield* ProviderHost.ProviderHost;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const inherited = { ...(yield* HostProcess.Environment) };
    for (const key of Object.keys(inherited))
      if (key.toUpperCase() === "MCODE_PROVIDER_API_KEY") delete inherited[key];
    const env = yield* mergeProviderInstanceEnvironment(input.environment, inherited);
    const key = env.MCODE_PROVIDER_API_KEY?.trim() || undefined;
    delete env.MCODE_PROVIDER_API_KEY;
    const fs = yield* FileSystem.FileSystem;
    const profileRoot = path.join(
      host.paths.stateDir,
      "minimax-code",
      Base64Url.encode(instanceId),
    );
    for (const region of ["global", "cn"] as const) {
      const clearKey = fs.remove(path.join(profileRoot, region, "config.yaml"), { force: true });
      if (key && config.region === region) {
        yield* Effect.addFinalizer(() =>
          clearKey.pipe(Effect.tapError(Effect.logError), Effect.ignore),
        );
      } else {
        yield* clearKey;
      }
    }
    // ACP authenticate saves API keys into config.yaml. Keep those writes out of the user's
    // subscription profile, including when the instance switches back to OAuth.
    const dataDir = key
      ? path.join(profileRoot, config.region)
      : path.resolve(
          expandHomePath(
            env.MINIMAX_DATA_DIR || env.MAVIS_DATA_DIR || path.join(home, ".minimax"),
            home,
          ),
        );
    const account = yield* miniMaxAccount(config.region, dataDir);
    const environment = {
      ...env,
      ...(key ? { MCODE_PROVIDER_API_KEY: key } : {}),
      MINIMAX_DATA_DIR: dataDir,
      MAVIS_REGION: account.namespace,
      MCODE_DISABLE_TELEMETRY: "1",
    };
    const executable = expandHomePath(config.binaryPath, home) || "mcode";
    const settings = { ...config, enabled };
    const continuationIdentity = {
      driverKind,
      continuationKey: `minimaxCode:${instanceId}:${account.directory}`,
    };
    const stamp = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      driverKind,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const readAuth = key
      ? Effect.succeed({
          revision: "api_key",
          auth: { status: "unknown", type: "api_key", label: "M Plan API key" } as const,
        })
      : readAccountState(account).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    const quota = yield* makeMiniMaxQuotaProbe(account, key);
    const readQuota = withUsageAccess(input.usageAccess ?? Effect.succeed(false), quota);
    const live = yield* SubscriptionRef.make<{
      readonly models?: ReadonlyArray<ServerProviderModel>;
      readonly auth?: { readonly revision: string; readonly authenticated: boolean };
    }>({});
    const lastCheckedRevision = yield* Ref.make<string | undefined>(undefined);
    const decorate = Effect.fn("MiniMaxCode.decorate")(function* (provider: ServerProvider) {
      if (!provider.installed || !enabled) return provider;
      const observed = yield* SubscriptionRef.get(live);
      const auth =
        observed.auth && observed.auth.revision === (yield* Ref.get(lastCheckedRevision))
          ? {
              ...provider.auth,
              status: observed.auth.authenticated
                ? ("authenticated" as const)
                : ("unauthenticated" as const),
            }
          : provider.auth;
      const snapshot = {
        ...provider,
        auth,
        ...(observed.models && auth.status !== "unauthenticated"
          ? { models: miniMaxModels(observed.models, settings), modelsIncomplete: false }
          : {}),
        ...(auth.status === "unauthenticated"
          ? {
              usageLimits: undefined,
              message: key
                ? "Check the M Plan API key and account region in provider settings."
                : "Sign in to MiniMax Code in provider settings.",
            }
          : {}),
      };
      return login?.stampSnapshot(snapshot) ?? snapshot;
    });
    const login = key
      ? undefined
      : yield* makeTerminalLoginAuth({
          instanceId,
          enabled,
          executable,
          cwd: host.paths.cwd,
          environment,
          credentialBinding: { owner: "provider", key: `minimaxCode:${account.directory}` },
          methods: [
            {
              id: "login",
              name: "MiniMax account",
              description: null,
              args: ["login", "--region", config.region, "--no-browser"],
            },
          ],
          logoutArgs: ["logout", "--region", config.region],
          refresh: Effect.suspend((): Effect.Effect<ServerProvider> => snapshot.refresh),
        });
    const checkQuotaForCurrentAccount = Effect.fn("MiniMaxCode.checkQuotaForAccount")(function* ({
      revision,
      auth,
    }: Effect.Success<typeof readAuth>) {
      const observation = (yield* SubscriptionRef.get(live)).auth;
      if (
        auth.status === "unauthenticated" ||
        (observation?.revision === revision && !observation.authenticated)
      )
        return undefined;
      return yield* readQuota;
    });
    const check = Effect.gen(function* () {
      const cli = yield* probeMiniMaxCli(executable, environment).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const accountState = yield* readAuth;
      yield* Ref.set(lastCheckedRevision, accountState.revision);
      const usageLimits =
        cli.installed && !cli.message
          ? yield* checkQuotaForCurrentAccount(accountState)
          : undefined;
      return stamp(
        yield* buildMiniMaxStatus(settings, {
          ...cli,
          auth: accountState.auth,
          usageLimits,
        }),
      );
    });
    const managed = yield* makeManagedServerProvider({
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: "@minimax-ai/code",
          }),
        ),
      getSettings: Effect.succeed(settings),
      streamSettings: Stream.empty,
      haveSettingsChanged: () => false,
      initialSnapshot: () => buildMiniMaxStatus(settings).pipe(Effect.map(stamp)),
      checkProvider: check,
      checkUsageLimits: readAuth.pipe(Effect.flatMap(checkQuotaForCurrentAccount)),
    });
    const snapshot = {
      ...managed,
      getSnapshot: managed.getSnapshot.pipe(Effect.flatMap(decorate)),
      refresh: Effect.gen(function* () {
        if (key) {
          yield* SubscriptionRef.updateSome(live, (previous) => {
            if (previous.auth?.authenticated !== false) return Option.none();
            const { auth: _rejected, ...rest } = previous;
            return Option.some(rest);
          });
        }
        return yield* managed.refresh.pipe(Effect.flatMap(decorate));
      }),
      streamChanges: Stream.merge(
        managed.streamChanges,
        SubscriptionRef.changes(live).pipe(Stream.mapEffect(() => managed.getSnapshot)),
      ).pipe(Stream.mapEffect(decorate)),
    };
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: driverKind,
      getCapabilities: () => Effect.succeed(MiniMaxCodeProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeMiniMaxAdapter }) =>
        makeMiniMaxAdapter({
          instanceId,
          executable,
          environment,
          keyAuthentication: Boolean(key),
          observeOptions: (options) =>
            SubscriptionRef.updateSome(live, (previous) => {
              const models = sessionModels(options, previous.models ?? []);
              return models?.length && !Equal.equals(models, previous.models)
                ? Option.some({ ...previous, models })
                : Option.none();
            }),
          observeAuth: (authenticated) =>
            readAuth.pipe(
              Effect.tap(({ revision }) => Ref.set(lastCheckedRevision, revision)),
              Effect.flatMap(({ revision }) =>
                SubscriptionRef.updateSome(live, (previous) =>
                  previous.auth?.authenticated === authenticated &&
                  previous.auth.revision === revision
                    ? Option.none()
                    : Option.some({ ...previous, auth: { revision, authenticated } }),
                ),
              ),
            ),
        }),
    });
    return {
      instanceId,
      driverKind,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      orchestrationAdapter,
      snapshot,
      textGeneration,
      ...(login?.controller ? { auth: login.controller } : {}),
    } satisfies ProviderInstance;
  },
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: driverKind,
            instanceId: input.instanceId,
            detail: "Could not initialize MiniMax Code.",
            cause,
          }),
      ),
    ),
);

export type MiniMaxCodeDriverEnv = Exclude<Effect.Services<ReturnType<typeof create>>, Scope.Scope>;
const decodeSettings = Schema.decodeSync(MiniMaxCodeSettings);
export const MiniMaxCodeDriver: ProviderDriver<MiniMaxCodeSettings, MiniMaxCodeDriverEnv> = {
  driverKind,
  metadata: { displayName: "MiniMax Code", supportsMultipleInstances: true },
  configSchema: MiniMaxCodeSettings,
  defaultConfig: () => decodeSettings({}),
  create,
};
