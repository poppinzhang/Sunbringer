import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import type { ServerProvider } from "@t3tools/contracts/server";
import { quoteCliBinary } from "@t3tools/shared/cliArgs";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { withHostCliInstallation } from "./hostCliDriver.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";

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
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: ProviderInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  const installationInfra = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "sunbringer-provider-install-route-test-" }),
    ModelManifest.layerTest,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Installation routing tests must not make HTTP requests.")),
    ),
    NodeCrypto.layer,
  );
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    NodeCrypto.layer,
    Layer.succeed(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, {
      reconcile: () => Effect.void,
      reloadSecrets: () => Effect.void,
      applySecret: () => Effect.succeed([]),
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
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<void>();
        return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
          listInstances: Effect.succeed(all),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return ProviderRegistry.ProviderRegistry.of({
          ...registry,
          refreshInstance: (id) =>
            Effect.sync(() => {
              calls.push("refresh");
              refreshedInstances.push(id);
            }).pipe(Effect.andThen(() => input.refresh?.() ?? Effect.succeed([]))),
        });
      }),
    ).pipe(Layer.provide(ProviderRegistryMock.layer())),
    Layer.succeed(
      VendorCliInstallation.VendorCliInstallation,
      VendorCliInstallation.VendorCliInstallation.of({
        start: (installInput) =>
          Effect.sync(() => {
            calls.push(`vendor-start:${installInput.driver}`);
            vendorStarts.push(installInput);
            return { ...state, driver: ProviderDriverKind.make(installInput.driver) };
          }),
        cancel: (vendorDriver, operationId) =>
          input.vendorOperations?.includes(operationId)
            ? Effect.sync(() => {
                calls.push(`vendor-cancel:${vendorDriver}`);
                return { ...state, driver: ProviderDriverKind.make(vendorDriver) };
              })
            : Effect.fail(
                new VendorCliInstallation.VendorCliInstallationError({
                  driver: vendorDriver,
                  operation: "cancel",
                  detail: "This installation is no longer current.",
                }),
              ),
        state: (vendorDriver) =>
          Effect.succeed({
            ...state,
            driver: ProviderDriverKind.make(vendorDriver),
            phase: input.vendorPhase ?? "idle",
          }),
        changes: (vendorDriver) =>
          Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
      }),
    ),
    Layer.effect(
      CodexInstallation.CodexInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* CodexInstallation.makeCodexInstallation({ baseDir: config.baseDir });
        return CodexInstallation.CodexInstallation.of({
          ...base,
          start: Effect.sync(() => {
            calls.push("codex-start");
            return { ...state, driver: ProviderDriverKind.make("codex") };
          }),
          state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
          changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
    Layer.effect(
      AntigravityInstallation.AntigravityInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* AntigravityInstallation.makeAntigravityInstallation({
          baseDir: config.baseDir,
          updateChecksEnabled: Effect.succeed(false),
        });
        return AntigravityInstallation.AntigravityInstallation.of({
          ...base,
          supported: true,
          start: Effect.sync(() => {
            calls.push("start");
            return { ...state, operationId: "install-1", phase: "downloading" as const };
          }),
          cancel: () =>
            Effect.sync(() => {
              calls.push("cancel");
              return state;
            }),
          state: Effect.succeed({ ...state, canRemove: input.managedRuntime ?? false }),
          resolveCompatiblePath: () =>
            Effect.succeed(
              input.agyOnPath
                ? {
                    executablePath: "/usr/local/bin/agy",
                    source: "path" as const,
                    version: "1.0.0",
                    managedVersionDirectory: null,
                  }
                : null,
            ),
          // Ends after its last state is handled, so `observed` marks the end of the service's watch.
          changes: Stream.fromIterable(input.installStates ?? [state]).pipe(
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          ),
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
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
        const spawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
          ...(yield* ChildProcessSpawner.ChildProcessSpawner),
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
    "checks account access once after an installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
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
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks every enabled instance on the managed runtime after each install", () =>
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
        installStates: [installed("install-1", "succeeded"), installed("install-2", "succeeded")],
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
      yield* Deferred.await(harness.observed);
      const eachInstall = [work.instanceId, personal.instanceId];
      assert.deepEqual(checked, [...eachInstall, ...eachInstall]);
      assert.deepEqual(harness.refreshedInstances, [...eachInstall, ...eachInstall]);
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

  it.effect.each([
    { kind: "claudeAgent", config: {}, expected: "vendor-start:claudeAgent" },
    { kind: "claudeAgent", config: { binaryPath: "claude" }, expected: "vendor-start:claudeAgent" },
    { kind: "codex", config: {}, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "existing" }, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    { kind: "antigravity", config: {}, expected: "vendor-start:antigravity" },
    // Settings' Update and Reinstall keep maintaining a managed runtime that is already there.
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
    // A runtime the running vendor install's fallback just made does not take the request over.
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      vendorPhase: "downloading",
      expected: "vendor-start:antigravity",
    },
    // Settings' Install managed runtime next to a compatible `agy` on PATH, which the script would keep.
    { kind: "antigravity", config: {}, agyOnPath: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
        // Only Antigravity has a fallback, and it is the managed runtime.
        assert.strictEqual(
          harness.vendorStarts[0]?.fallback !== undefined,
          expected === "vendor-start:antigravity",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "vendor-cancel:antigravity" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
