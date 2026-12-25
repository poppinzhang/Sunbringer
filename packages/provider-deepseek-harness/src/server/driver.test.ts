import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeepSeekHarnessSettings } from "../settings.ts";
import {
  DEEPSEEK_HARNESS_DRIVER_KIND,
  type DeepSeekHarnessSessionConfigOption,
} from "./acpSupport.ts";
import { DeepSeekHarnessDriver } from "./driver.ts";
import { DEEPSEEK_HARNESS_NPM_PACKAGE } from "./maintenance.ts";
import { makeDeepSeekHarnessProvider } from "./status.ts";

const decodeSettings = Schema.decodeUnknownSync(DeepSeekHarnessSettings);

const layerTest = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected HTTP call in test")),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);

function recordingSpawner(
  launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>,
) {
  return ChildProcessSpawner.make((command) => {
    const standard = ChildProcess.isStandardCommand(command);
    if (standard) {
      launches.push({
        command: command.command,
        args: command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
      });
    }
    const version = standard && command.args.join(" ") === "--version";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(version ? 0 : 2)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(version ? 0 : 2),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: version ? Stream.encodeText(Stream.make("0.2.2-rc.5\n")) : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.layer(layerTest)("DeepSeekHarnessDriver", (it) => {
  it.effect(
    "expands ~/ binaryPath and DSH_HOME continuation identity and runs only --version",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        const instance = yield* DeepSeekHarnessDriver.create({
          instanceId: ProviderInstanceId.make("dsh-work"),
          displayName: "DeepSeek Work",
          enabled: true,
          environment: [],
          config: decodeSettings({
            binaryPath: "~/.local/bin/dsh",
            homePath: "~/.dsh-work",
          }),
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            recordingSpawner(launches),
          ),
        );

        assert.equal(
          instance.continuationIdentity.continuationKey,
          `deepseekHarness:home:${path.resolve(path.join("/test-home", ".dsh-work"))}`,
        );

        const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
        assert.isFalse(capabilities.sessions.supportsRuntimeModeSwitchOnResume);
        assert.isFalse(capabilities.threads.canForkThread);
        const snapshot = yield* instance.snapshot.refresh;
        const expectedBinary = path.join("/test-home", ".local", "bin", "dsh");
        const dshLaunches = launches.filter((entry) => entry.command === expectedBinary);
        assert.isNotEmpty(dshLaunches);
        for (const launch of dshLaunches) {
          assert.deepEqual(launch.args, ["--version"]);
        }
        assert.isTrue(launches.some((entry) => entry.args.includes("@deepseek-ai/dsh@latest")));
        assert.isTrue(snapshot.installed);
        assert.equal(snapshot.version, "0.2.2-rc.5");
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.auth.status, "unknown");
        assert.equal(snapshot.versionAdvisory?.currentVersion, "0.2.2-rc.5");
      }),
  );

  it.effect(
    "stays selectable with auth unknown until a turn verifies it, reports a credential error, and recovers on the next check",
    () =>
      Effect.gen(function* () {
        const launches: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];
        const instanceId = ProviderInstanceId.make("deepseekHarness");
        const stampIdentity = withInstanceIdentity({
          instanceId,
          driverKind: DEEPSEEK_HARNESS_DRIVER_KIND,
          displayName: "DeepSeek Harness",
          accentColor: undefined,
          continuationGroupKey: "deepseekHarness:instance:deepseekHarness",
        });

        const provider = yield* makeDeepSeekHarnessProvider(decodeSettings({ enabled: true }), {
          environment: { DEEPSEEK_API_KEY: "sk-invalid-key" },
          stampIdentity,
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: DEEPSEEK_HARNESS_DRIVER_KIND,
                packageName: DEEPSEEK_HARNESS_NPM_PACKAGE,
              }),
            ),
          enableProviderUpdateChecks: Effect.succeed(false),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            recordingSpawner(launches),
          ),
        );

        const probed = yield* provider.snapshot.refresh;
        assert.equal(probed.status, "ready");
        assert.deepEqual(probed.auth, {
          status: "unknown",
          type: "api_key",
          label: "DeepSeek API key",
        });

        // Derived from `dsh@0.2.2-rc.5` source (`dsh-llm-deepseek/src/listing-cache.ts`):
        // even with an invalid API key, `session/new` falls back to the bundled catalog.
        const catalogFromSession: ReadonlyArray<DeepSeekHarnessSessionConfigOption> = [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: '["deepseek-official","deepseek-v4-flash"]',
            options: [
              {
                group: "deepseek-official",
                name: "DeepSeek",
                options: [
                  {
                    value: '["deepseek-official","deepseek-v4-flash"]',
                    name: "deepseek-v4-flash",
                  },
                  { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
                  { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
                ],
              },
            ],
          },
          {
            id: "reasoning_effort",
            name: "Reasoning effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "off", name: "Off" },
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
          },
        ];

        // Model discovery populates the picker but must never mark auth authenticated.
        yield* provider.onSessionStarted(catalogFromSession);
        const afterSession = yield* provider.snapshot.refresh;
        assert.equal(afterSession.status, "ready");
        assert.equal(afterSession.auth.status, "unknown");
        assert.deepEqual(
          afterSession.models.map((model) => model.slug),
          ['["deepseek-official","deepseek-flash"]', '["deepseek-official","deepseek-v4-pro"]'],
        );

        // Auth becomes ready only after a turn completes on a verified provider route.
        yield* provider.onTurnCompleted("deepseek-account");
        const ready = yield* provider.snapshot.refresh;
        assert.equal(ready.status, "ready");
        assert.deepEqual(ready.auth, {
          status: "authenticated",
          type: "account",
          label: "DeepSeek Account",
        });

        // A credential error mid-turn reverts auth to unauthenticated.
        const published = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* provider.onAuthRequired();
        const signedOut = Option.getOrThrow(yield* Fiber.join(published));
        assert.equal(signedOut.status, "warning");
        assert.deepEqual(signedOut.auth, { status: "unauthenticated" });
        assert.deepEqual(
          signedOut.models.map((model) => model.slug),
          ["default"],
        );

        // The next check makes the provider selectable again: the user may have signed in since.
        const rechecked = yield* provider.snapshot.refresh;
        assert.equal(rechecked.status, "ready");
        assert.deepEqual(rechecked.auth, {
          status: "unknown",
          type: "api_key",
          label: "DeepSeek API key",
        });
      }),
  );
});
