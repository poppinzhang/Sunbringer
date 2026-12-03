import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import { quoteCliBinary } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withHostCliInstallation } from "./hostCliDriver.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    rebuild?: (ids: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<ProviderInstance>;
    refresh?: () => Effect.Effect<ReadonlyArray<ServerProvider>>;
  } = {},
) {
  const calls: string[] = [];
  const refreshed = yield* Deferred.make<void>();
  const lastRefreshes = yield* Queue.unbounded<void>();
  const observed = yield* Deferred.make<void>();
  const listening = yield* Deferred.make<void>();
  const installationState = yield* SubscriptionRef.make(state);
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  let watches = 0;
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    NodeCrypto.layer,
    Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
      rebuild: (ids) =>
        input.rebuild
          ? input.rebuild(ids).pipe(
              Effect.tap((rebuilt) =>
                Effect.sync(() => {
                  all[0] = rebuilt;
                }),
              ),
              Effect.asVoid,
            )
          : Effect.void,
    }),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
        }).pipe(
          Effect.andThen(() => input.refresh?.() ?? Effect.succeed([])),
          Effect.tap(() => Deferred.succeed(refreshed, undefined)),
          Effect.tap(() =>
            id === all.at(-1)?.instanceId ? Queue.offer(lastRefreshes, undefined) : Effect.void,
          ),
        ),
    }),
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "/unused-managed-codex",
      start: Effect.sync(() => {
        calls.push("codex-start");
        return { ...state, driver: ProviderDriverKind.make("codex") };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          return { ...state, driver: ProviderDriverKind.make("codex") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
        }),
    }),
    Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/unused-managed-runtime",
      checkForUpdate: Effect.void,
      start: Effect.sync(() => {
        calls.push("start");
        return { ...state, operationId: "install-1", phase: "downloading" as const };
      }).pipe(Effect.tap((started) => SubscriptionRef.set(installationState, started))),
      cancel: () =>
        Effect.sync(() => {
          calls.push("cancel");
          return state;
        }),
      state: Effect.succeed(state),
      changes: all.some((entry) => entry.refreshModels)
        ? SubscriptionRef.changes(installationState).pipe(
            Stream.onStart(
              Effect.sync(() => {
                watches++;
              }),
            ),
            Stream.tap(() => Deferred.succeed(listening, undefined)),
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          )
        : Stream.succeed(state),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("remove");
        }),
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const connect = Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  const router = yield* connect;
  return {
    router,
    connect,
    listening,
    calls,
    refreshed,
    lastRefreshes,
    watches: () => watches,
    observed,
    installationState,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

describe("provider installation routing", () => {
  it.effect.each([0, 9])(
    "runs a shared official installer once and checks the linked instance (version command exits %i)",
    (versionExit) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "host-agent-install-" });
        const directory = path.join(home, ".local", "bin");
        const binary = path.join(directory, "muse");
        const env = { HOME: home, PATH: home };
        const id = ProviderInstanceId.make("my-muse");
        const driverKind = ProviderDriverKind.make("muse");
        const release = yield* Deferred.make<void>();
        const processes: string[] = [];
        const spawner = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
          exitCode: (command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Expected a standard command.");
              processes.push(command.command);
              if (command.command === binary) {
                assert.deepEqual(command.args, ["--version"]);
                return ChildProcessSpawner.ExitCode(versionExit);
              }
              assert.strictEqual(command.command, "bash");
              assert.include(command.args.join(" "), "https://dev.meta.ai/install.sh");
              assert.notProperty(command.options.env, "PROVIDER_TOKEN");
              yield* Deferred.await(release);
              yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
              yield* fs.writeFileString(binary, "", { mode: 0o755 }).pipe(Effect.orDie);
              return ChildProcessSpawner.ExitCode(0);
            }),
        });
        const configSchema = Schema.Struct({ binaryPath: Schema.String });
        const driver = withHostCliInstallation({
          driverKind,
          metadata: { displayName: "Muse Code" },
          configSchema,
          defaultConfig: () => ({ binaryPath: "muse" }),
          create: ({ config, instanceId, enabled }) =>
            Effect.sync(() => {
              const installed = config.binaryPath === binary;
              const checked = Effect.succeed<ServerProvider>({
                instanceId,
                driver: driverKind,
                enabled,
                installed,
                version: installed ? "1.2.3" : null,
                status: installed ? "ready" : "error",
                auth: { status: "unknown" },
                checkedAt: "2026-11-01T00:00:00.000Z",
                ...(installed
                  ? { message: "Muse Code returned no models. Run `muse login`." }
                  : {}),
                models: [],
                skills: [],
                slashCommands: [],
              });
              return {
                instanceId,
                driverKind,
                enabled,
                displayName: undefined,
                continuationIdentity: { driverKind, continuationKey: instanceId },
                orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                textGeneration: {} as ProviderInstance["textGeneration"],
                snapshot: {
                  getSnapshot: checked,
                  refresh: checked,
                  streamChanges: Stream.fromEffect(checked),
                  resolveMaintenance: () => Effect.die("unexpected update"),
                  applyUsageLimits: () => Effect.void,
                },
              };
            }),
        });
        const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Scope.Scope>();
        const create = driver
          .create({
            instanceId: id,
            enabled: true,
            displayName: undefined,
            config: driver.defaultConfig(),
            environment: [{ name: "PROVIDER_TOKEN", value: "private", sensitive: true }],
          })
          .pipe(
            Effect.provide(spawner),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideContext(services),
            Effect.orDie,
          );
        let current = yield* create;
        assert.isTrue((yield* current.snapshot.getSnapshot).setup?.canInstall);
        const harness = yield* makeHarness({
          instance: current,
          rebuild: (ids) =>
            create.pipe(
              Effect.tap((rebuilt) =>
                Effect.sync(() => {
                  assert.deepEqual(ids, [id]);
                  current = rebuilt;
                }),
              ),
            ),
          refresh: () => current.snapshot.refresh.pipe(Effect.map((snapshot) => [snapshot])),
        });
        const target = { instanceId: id };
        const started = yield* harness.router.start(target);
        assert.strictEqual((yield* harness.router.start(target)).operationId, started.operationId);
        yield* Deferred.succeed(release, undefined);
        const terminal = yield* Stream.runHead(
          harness.router
            .subscribe(target)
            .pipe(
              Stream.filter((state) => state.phase === "failed" || state.phase === "succeeded"),
            ),
        );
        assert.deepEqual(processes, ["bash", binary]);
        const settled = Option.getOrThrow(terminal);
        if (versionExit === 0) {
          assert.strictEqual(settled.phase, "succeeded");
          assert.strictEqual(settled.installedVersion, "1.2.3");
          const installed = yield* current.snapshot.getSnapshot;
          assert.strictEqual(installed.installed, true);
          // PATH still lacks the installer's directory, so the command to run names the binary.
          assert.strictEqual(installed.executablePath, binary);
          assert.strictEqual(
            installed.message,
            `Muse Code returned no models. Run \`${quoteCliBinary(binary, false)} login\`.`,
          );
        } else {
          assert.strictEqual(settled.phase, "failed");
          assert.include(settled.message, "version check");
        }
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect.each([
    { phase: "succeeded", enabled: true, checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", enabled: true, checkFails: true, expectedChecks: 1 },
    { phase: "succeeded", enabled: false, checkFails: false, expectedChecks: 0 },
    { phase: "cancelled", enabled: true, checkFails: false, expectedChecks: 0 },
    { phase: "failed", enabled: true, checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        const harness = yield* makeHarness({
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Effect.gen(function* () {
          const first = yield* harness.connect;
          const second = yield* harness.connect;
          yield* Effect.all([first.start({ instanceId }), second.start({ instanceId })], {
            concurrency: "unbounded",
          });
          yield* Deferred.await(harness.listening);
        }).pipe(Effect.scoped);
        assert.isFalse(yield* Deferred.isDone(harness.observed));
        assert.strictEqual(checks, 0);
        yield* SubscriptionRef.set(harness.installationState, {
          ...state,
          operationId: "install-1",
          phase,
          installedVersion: phase === "succeeded" ? "1.5.1" : null,
        });
        yield* Deferred.await(harness.observed);
        if (expectedChecks > 0) yield* Deferred.await(harness.refreshed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(
          harness.calls,
          expectedChecks > 0 ? ["start", "start", "refresh"] : ["start", "start"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "checks every enabled instance on the managed runtime once, whichever instance started the install",
    () =>
      Effect.gen(function* () {
        const checked: string[] = [];
        const managed = (id: string, enabled: boolean) =>
          Object.assign(instance(driver, ProviderInstanceId.make(id)), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checked.push(id);
              }),
          });
        const work = managed("antigravity_work", true);
        const personal = managed("antigravity_personal", true);
        const harness = yield* makeHarness({
          // The disabled default instance is listed first, as server.getConfig lists it.
          instance: managed("antigravity", false),
          others: [managed("antigravity_custom", true), work, personal],
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("antigravity_custom")]: {
                driver,
                config: { binaryPath: "/external/agy" },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const first = yield* harness.connect;
          const second = yield* harness.connect;
          yield* Effect.all(
            [first.start({ instanceId }), second.start({ instanceId: personal.instanceId })],
            { concurrency: "unbounded" },
          );
          yield* Deferred.await(harness.listening);
        }).pipe(Effect.scoped);
        yield* SubscriptionRef.set(harness.installationState, {
          ...state,
          operationId: "install-1",
          phase: "succeeded",
          installedVersion: "1.5.8",
        });
        yield* Deferred.await(harness.observed);
        // Instances refresh in list order, so the last one's refresh ends a watch's pass.
        yield* Queue.take(harness.lastRefreshes);
        assert.deepEqual(checked, [work.instanceId, personal.instanceId]);
        // Let every other watch of this install finish its pass; none may refresh again.
        yield* Queue.takeN(harness.lastRefreshes, harness.watches() - 1);
        assert.deepEqual(checked, [work.instanceId, personal.instanceId]);
        assert.deepEqual(harness.refreshedInstances, [work.instanceId, personal.instanceId]);
        assert.strictEqual(harness.watches(), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps external installs manual without hiding shared install status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { binaryPath: "/external/agy" },
            },
          },
        },
      });
      const start = yield* Effect.flip(harness.router.start({ instanceId }));
      const remove = yield* Effect.flip(harness.router.remove({ instanceId }));
      assert.include(start.detail, "custom executable");
      assert.include(remove.detail, "custom executable");
      const observed = yield* Stream.runCollect(harness.router.subscribe({ instanceId }));
      assert.deepEqual(Array.from(observed), [state]);
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-install-route-" });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
