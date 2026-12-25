import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { KimiCodeDriver } from "./driver.ts";
import { fakeSpawner, mockHttp, platform, testHome } from "./testHelpers.ts";

const services = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(
  Layer.provideMerge(platform),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
);
it.effect(
  "binds subscriptions to their home and selects API-key auth only for the configured instance",
  () =>
    Effect.gen(function* () {
      const { home } = yield* testHome();
      const create = (key?: string) =>
        KimiCodeDriver.create({
          instanceId: ProviderInstanceId.make(key ? "key-instance" : "sub-instance"),
          displayName: undefined,
          enabled: true,
          config: { ...KimiCodeDriver.defaultConfig(), homePath: home },
          environment: key ? [{ name: "KIMI_API_KEY", value: key, sensitive: true }] : [],
        }).pipe(Effect.provideService(HostProcess.Environment, { KIMI_API_KEY: "ambient" }));
      const subscription = yield* create();
      assert.deepEqual(subscription.auth?.credentialBinding, {
        owner: "provider",
        key: "kimiCode:home:" + home,
      });
      assert.equal((yield* subscription.snapshot.refresh).auth.status, "unauthenticated");
      const key = yield* create("instance-test");
      assert.isUndefined(key.auth);
      const snapshot = yield* key.snapshot.refresh;
      assert.equal(snapshot.status, "ready");
      assert.deepEqual(snapshot.auth, {
        type: "api_key",
        status: "authenticated",
        label: "Kimi API key",
      });
      assert.equal(snapshot.usageLimits?.unavailable?.reason, "unsupported");
      assert.isFalse(snapshot.setup?.canAuthenticate);
      assert.isFalse(snapshot.showInteractionModeToggle);
      assert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto",
        "full-access",
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        fakeSpawner(() => ({ code: 0, output: "2.9.0" })),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        mockHttp(() => {
          throw new Error("Unexpected HTTP request");
        }),
      ),
      Effect.provide(services),
    ),
);

const liveBinary = HostProcess.Environment.defaultValue().KIMI_CODE_TEST_BINARY;
it.live.skipIf(!liveBinary)(
  "opens and resumes a Kimi CLI conversation with native model and mode settings",
  () =>
    Effect.gen(function* () {
      const { home, path } = yield* testHome();
      const instanceId = ProviderInstanceId.make("cli-test");
      const cliEnvironment = {
        HOME: home,
        USERPROFILE: home,
        PATH: path.dirname(yield* HostProcess.ExecutablePath),
        DO_NOT_TRACK: "1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        HTTP_PROXY: "http://127.0.0.1:1",
      };
      const instance = yield* KimiCodeDriver.create({
        instanceId,
        displayName: undefined,
        enabled: true,
        config: { ...KimiCodeDriver.defaultConfig(), binaryPath: liveBinary!, homePath: home },
        environment: [
          { name: "KIMI_API_KEY", value: "fixture-only", sensitive: true },
          { name: "KIMI_CODE_BASE_URL", value: "http://127.0.0.1:1/coding/v1", sensitive: false },
        ],
      }).pipe(Effect.provideService(HostProcess.Environment, cliEnvironment));
      assert.equal((yield* instance.snapshot.refresh).auth.type, "api_key");
      const modelSelection = {
        instanceId,
        model: "default",
        options: [{ id: "thinking", value: "off" }],
      };
      const runtimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: home,
      } as const;
      const threadId = ThreadId.make("cli-test-thread");
      const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
      assert.isTrue(capabilities.sessions.supportsRuntimeModeSwitchOnResume);
      assert.isFalse(capabilities.threads.canForkThread);
      const session = yield* instance.orchestrationAdapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cli-test-session"),
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      assert.isFalse(session.providerSession.capabilities.threads.canForkThread);
      yield* session.resumeThread({
        providerThread: thread,
        threadId,
        modelSelection,
        runtimePolicy: { ...runtimePolicy, runtimeMode: "auto" },
      });
      yield* session.resumeThread({
        providerThread: thread,
        threadId,
        modelSelection,
        runtimePolicy: { ...runtimePolicy, runtimeMode: "full-access" },
      });
      const snapshot = yield* instance.snapshot.getSnapshot;
      const model = snapshot.models.find((m) => m.slug === "__kimi_env_model__");
      assert.includeDeepMembers(
        model?.capabilities?.optionDescriptors?.map((d) => [d.id, d.currentValue]) ?? [],
        [["thinking", "off"]],
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        HttpClient.HttpClient,
        mockHttp(() => {
          throw new Error("Unexpected remote account request");
        }),
      ),
      Effect.provide(services),
    ),
);
