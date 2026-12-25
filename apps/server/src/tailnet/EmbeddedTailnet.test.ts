// oxlint-disable effecttsgo/node-builtin-import -- The live test checks the sidecar's on-disk layout.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings as ServerSettingsType } from "@t3tools/contracts/settings";
import type { EmbeddedTailnetStatus } from "@t3tools/contracts/tailnet";
import type { DeepPartial } from "@t3tools/shared/Struct";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  normalizeEmbeddedTailnetControlUrl,
  sanitizeEmbeddedTailnetHostname,
  TAILSCALE_DEFAULT_CONTROL_URL,
} from "./controlUrl.ts";
import * as EmbeddedTailnet from "./EmbeddedTailnet.ts";
import * as EmbeddedTailnetBinary from "./EmbeddedTailnetBinary.ts";

const TARGET_URL = "http://127.0.0.1:4888";
const LOGIN_URL = "https://login.tailscale.com/a/abc123";
const SECRET_KEY = "tskey-auth-kSECRETxyz";

type SidecarCommand = Record<string, unknown> & { readonly type: string; readonly id: string };
type SidecarState = "starting" | "needsLogin" | "needsApproval" | "running";

const encodeLine = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);

const splitLines = (buffer: string) => {
  const parts = buffer.split("\n");
  return {
    commands: parts.slice(0, -1).map((line) => JSON.parse(line) as SidecarCommand),
    rest: parts.at(-1) ?? "",
  };
};

const sidecarStatus = (
  state: SidecarState | "stopped",
  command?: SidecarCommand,
  error?: string,
) => ({
  state,
  controlUrl: "",
  ...(command === undefined ? {} : { hostname: command.hostname }),
  ...(state === "needsLogin" ? { loginUrl: LOGIN_URL } : {}),
  ...(state === "running"
    ? { magicDnsName: "sunbringer-test-mac.tail1234.ts.net", tailnetName: "example.com" }
    : {}),
  tailscaleIps: state === "running" ? ["100.64.0.7", "fd7a:115c:a1e0::7"] : [],
  tags: state === "running" ? ["tag:sunbringer"] : [],
  tagged: state === "running",
  port: 3773,
  ...(error === undefined ? {} : { error }),
});

interface FakeProcess {
  readonly exit: (code: number) => Effect.Effect<void>;
  readonly exited: Effect.Effect<boolean>;
}

/** An in-memory `sunbringer-tailnet` that speaks the NDJSON protocol from main.go. */
const makeFakeSidecar = Effect.gen(function* () {
  const spawned = yield* Queue.unbounded<FakeProcess>();
  const commands: Array<SidecarCommand> = [];
  const behavior = {
    state: "running" as SidecarState,
    loginUrl: true,
    onStart: (
      response: Effect.Effect<void>,
      _publish: (state: SidecarState) => Effect.Effect<void>,
    ) => response,
    protocolVersion: 1,
    error: undefined as string | undefined,
  };
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exitCode = yield* Deferred.make<number>();
      const push = (value: unknown) => Queue.offer(stdout, encodeLine(value)).pipe(Effect.asVoid);
      const exit = (code: number) =>
        Deferred.succeed(exitCode, code).pipe(Effect.andThen(Queue.end(stdout)), Effect.asVoid);
      yield* push({ type: "hello", protocolVersion: behavior.protocolVersion });
      let buffer = "";
      const stdin = Sink.forEach((chunk: Uint8Array) =>
        Effect.gen(function* () {
          const split = splitLines(buffer + new TextDecoder().decode(chunk));
          buffer = split.rest;
          for (const command of split.commands) {
            commands.push(command);
            const status =
              command.type === "start"
                ? sidecarStatus(behavior.state, command, behavior.error)
                : sidecarStatus("stopped");
            if (status.state === "needsLogin" && !behavior.loginUrl) delete status.loginUrl;
            const response = push({ type: "response", id: command.id, ok: true, status });
            if (command.type === "start") {
              yield* behavior.onStart(response, (state) =>
                push({ type: "status", status: sidecarStatus(state, command) }),
              );
            } else {
              yield* push({ type: "status", status });
              yield* response;
            }
          }
        }),
      );
      yield* Queue.offer(spawned, { exit, exited: Deferred.isDone(exitCode) });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Deferred.await(exitCode).pipe(Effect.map(ChildProcessSpawner.ExitCode)),
        exitStatus: Deferred.await(exitCode).pipe(
          Effect.map((code) => ({
            _tag: "Exited" as const,
            code: ChildProcessSpawner.ExitCode(code),
          })),
        ),
        isRunning: Effect.map(Deferred.isDone(exitCode), (done) => !done),
        kill: () => exit(143),
        unref: Effect.succeed(Effect.void),
        stdin,
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, spawned, commands, behavior };
});
type FakeSidecar = Effect.Success<typeof makeFakeSidecar>;

/** Test settings whose changes reach subscribers, as edits to settings.json do. */
const layerLiveSettings = (overrides: DeepPartial<ServerSettingsType>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ServerSettingsType>();
      return ServerSettings.ServerSettingsService.of({
        ...base,
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
      });
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest(overrides)));

const layerTailnet = (options: {
  /** Absent: the real spawner from NodeServices. */
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly settings?: DeepPartial<ServerSettingsType>;
  readonly policy?: ManagedPolicyDocument;
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly binary?: EmbeddedTailnetBinary.EmbeddedTailnetBinary["Service"]["resolve"];
}) =>
  EmbeddedTailnet.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerLiveSettings(options.settings ?? {}),
        ManagedPolicy.layerTest(options.policy),
        Layer.succeed(EmbeddedTailnetBinary.EmbeddedTailnetBinary, {
          resolve: options.binary ?? Effect.succeed("/fake/sunbringer-tailnet"),
        }),
        options.spawner === undefined
          ? Layer.empty
          : Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("tailnet-test"),
            label: "Test Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
        Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...options.config })),
        ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tailnet-" }))),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
  );

const waitForStatus = (predicate: (status: EmbeddedTailnetStatus) => boolean) =>
  Effect.flatMap(EmbeddedTailnet.EmbeddedTailnet, (tailnet) =>
    tailnet.subscribeStatus.pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const withFake = <A, E, R>(
  options: Omit<Parameters<typeof layerTailnet>[0], "spawner">,
  body: (fake: FakeSidecar) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSidecar;
    return yield* body(fake).pipe(
      Effect.provide(layerTailnet({ ...options, spawner: fake.spawner })),
    );
  }).pipe(Effect.scoped);

describe("EmbeddedTailnet control URL and hostname rules", () => {
  it.each([
    ["", TAILSCALE_DEFAULT_CONTROL_URL],
    ["  ", TAILSCALE_DEFAULT_CONTROL_URL],
    ["https://login.tailscale.com", TAILSCALE_DEFAULT_CONTROL_URL],
    ["https://controlplane.tailscale.com/", TAILSCALE_DEFAULT_CONTROL_URL],
    ["https://HS.Example.com:443/", "https://hs.example.com"],
    ["https://hs.example.com.:8443", "https://hs.example.com:8443"],
    ["https://[::1]:8443", "https://[::1]:8443"],
    ["https://[::ffff:192.0.2.1]/", "https://[::ffff:192.0.2.1]"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://fußball.example/", "https://xn--fuball-cta.example"],
  ])("normalizes %j like the sidecar", (raw, expected) => {
    const result = normalizeEmbeddedTailnetControlUrl(raw);
    assert.isTrue(Result.isSuccess(result));
    assert.equal(Result.getOrThrow(result), expected);
  });

  it.each([
    "http://hs.example.com",
    "https://user@hs.example.com",
    "https://hs.example.com..",
    "https://.hs.example.com",
    "https://hs..example.com",
    "https://hs\t.example.com",
    "https://hs.example.com/path",
    "https://hs.example.com?x=1",
    "https://hs.example.com#frag",
    "https:hs.example.com",
    "https://hs.example.com\\x",
    "https://hs.example.com:0",
    "ftp://hs.example.com",
  ])("rejects %j", (raw) => {
    assert.isTrue(Result.isFailure(normalizeEmbeddedTailnetControlUrl(raw)));
  });

  it.each([
    ["Poppin's MacBook Pro", "poppin-s-macbook-pro"],
    ["--Build__Box--", "build-box"],
    ["!!!", "sunbringer"],
    ["a".repeat(80), "a".repeat(63)],
  ])("sanitizes hostname %j", (raw, expected) => {
    assert.equal(sanitizeEmbeddedTailnetHostname(raw), expected);
  });

  it("hides the login URL from read-only views", () => {
    const status: EmbeddedTailnetStatus = {
      enabled: true,
      phase: "needsLogin",
      controlUrl: "",
      loginUrl: LOGIN_URL,
      tailscaleIps: [],
      tags: [],
      tagged: false,
      port: 3773,
      binaryAvailable: true,
    };
    const visible = EmbeddedTailnet.withoutEmbeddedTailnetLoginUrl(status);
    assert.notProperty(visible, "loginUrl");
    assert.equal(visible.phase, "needsLogin");
  });
});

describe("EmbeddedTailnet", () => {
  it.effect("saves settings without the auth key and stops the session before using one", () =>
    withFake({}, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        const settings = yield* ServerSettings.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        yield* tailnet.start(TARGET_URL);
        fake.behavior.state = "needsLogin";

        const first = yield* tailnet.configure({ enabled: true });
        assert.equal(first.phase, "needsLogin");
        assert.equal(first.loginUrl, LOGIN_URL);
        assert.equal(first.hostname, "sunbringer-test-mac");
        assert.deepEqual(
          fake.commands.map(({ id: _id, ...command }) => command),
          [
            {
              type: "start",
              stateDir: NodePath.join(config.stateDir, "tailnet"),
              controlUrl: TAILSCALE_DEFAULT_CONTROL_URL,
              hostname: "sunbringer-test-mac",
              targetUrl: TARGET_URL,
            },
          ],
        );

        fake.behavior.state = "running";
        const enrolled = yield* tailnet.configure({ enabled: true, authKey: SECRET_KEY });
        assert.equal(enrolled.phase, "running");
        assert.deepEqual(
          fake.commands.map((command) => [command.type, command.authKey]),
          [
            ["start", undefined],
            ["stop", undefined],
            ["start", SECRET_KEY],
          ],
        );
        // One process served all three commands.
        assert.equal(yield* Queue.size(fake.spawned), 1);

        const saved = yield* settings.getSettings;
        assert.deepEqual(saved.embeddedTailnet, { enabled: true, controlUrl: "", hostname: "" });
        assert.notInclude(JSON.stringify(saved), SECRET_KEY);
        assert.notInclude(JSON.stringify(yield* tailnet.getStatus), SECRET_KEY);

        // An unchanged configuration on a running node sends nothing.
        yield* tailnet.configure({ enabled: true });
        assert.lengthOf(fake.commands, 3);
      }),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "keeps a login URL published just %s the stale start response",
    (order) =>
      withFake({}, (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start(TARGET_URL);
          fake.behavior.state = "needsLogin";
          fake.behavior.loginUrl = false;
          fake.behavior.onStart = (response, publish) =>
            Effect.gen(function* () {
              if (order === "before") yield* publish("needsLogin");
              yield* response;
              if (order === "after") yield* publish("needsLogin");
              // Keep the stdin write in flight until the reader has published the URL.
              yield* tailnet.subscribeStatus.pipe(
                Stream.filter((status) => status.loginUrl === LOGIN_URL),
                Stream.runHead,
              );
            });

          const first = yield* tailnet.configure({ enabled: true });
          assert.equal(first.loginUrl, LOGIN_URL);
          const unchanged = yield* tailnet.configure({ enabled: true });
          assert.equal(unchanged.loginUrl, LOGIN_URL);
          assert.lengthOf(fake.commands, 1);
        }),
      ),
  );

  it.effect("retries a login that has no URL by starting over without the old key", () =>
    withFake({}, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        yield* tailnet.start(TARGET_URL);
        // A rejected key leaves the node waiting for login with no URL.
        fake.behavior.state = "needsLogin";
        fake.behavior.loginUrl = false;
        const stuck = yield* tailnet.configure({ enabled: true, authKey: SECRET_KEY });
        assert.equal(stuck.phase, "needsLogin");
        assert.notProperty(stuck, "loginUrl");

        fake.behavior.loginUrl = true;
        const retried = yield* tailnet.configure({ enabled: true });
        assert.equal(retried.loginUrl, LOGIN_URL);
        assert.deepEqual(
          fake.commands.map((command) => [command.type, command.authKey]),
          [
            ["start", SECRET_KEY],
            ["stop", undefined],
            ["start", undefined],
          ],
        );
      }),
    ),
  );

  it.effect("rejects an invalid control server before saving it", () =>
    withFake({}, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        const settings = yield* ServerSettings.ServerSettingsService;
        const error = yield* Effect.flip(
          tailnet.configure({ enabled: true, controlUrl: "http://headscale.example.com" }),
        );
        assert.instanceOf(error, EmbeddedTailnet.EmbeddedTailnetInvalidControlUrlError);
        assert.isFalse((yield* settings.getSettings).embeddedTailnet.enabled);
        assert.lengthOf(fake.commands, 0);
      }),
    ),
  );

  it.effect("applies saved setting changes while running, and stops when turned off", () =>
    withFake({}, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* tailnet.start(TARGET_URL);
        assert.equal((yield* tailnet.getStatus).phase, "disabled");

        yield* settings.updateSettings({
          embeddedTailnet: { enabled: true, controlUrl: "https://hs.example.com", hostname: "box" },
        });
        const running = yield* waitForStatus((status) => status.phase === "running");
        assert.deepEqual(running.tailscaleIps, ["100.64.0.7", "fd7a:115c:a1e0::7"]);
        assert.isTrue(running.tagged);
        assert.equal(running.controlUrl, "https://hs.example.com");
        assert.equal(running.hostname, "box");
        assert.equal(fake.commands[0]?.controlUrl, "https://hs.example.com");
        const process = yield* Queue.take(fake.spawned);

        yield* settings.updateSettings({ embeddedTailnet: { enabled: false } });
        yield* waitForStatus((status) => status.phase === "disabled");
        assert.isTrue(yield* process.exited);
      }),
    ),
  );

  it.effect("keeps the node off when the managed policy refuses remote clients", () =>
    withFake(
      {
        settings: { embeddedTailnet: { enabled: true } },
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { clients: ["local-browser"] },
        },
      },
      (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start(TARGET_URL);
          const refused = yield* waitForStatus((status) => status.error !== undefined);
          assert.equal(refused.phase, "stopped");
          assert.include(refused.error, "Example Corp");
          assert.equal(yield* Queue.size(fake.spawned), 0);

          const error = yield* Effect.flip(tailnet.configure({ enabled: true }));
          assert.equal(error._tag, "ManagedPolicyRefusedError");
          const off = yield* tailnet.configure({ enabled: false });
          assert.equal(off.phase, "disabled");
        }),
    ),
  );

  it.effect("refuses configure when startup flags own the setting, but still resets", () =>
    withFake({ config: { embeddedTailnetEnabled: false } }, () =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        assert.isTrue((yield* tailnet.getStatus).managedByEnv);
        const error = yield* Effect.flip(tailnet.configure({ enabled: true }));
        assert.instanceOf(error, EmbeddedTailnet.EmbeddedTailnetManagedByEnvironmentError);
        assert.equal((yield* tailnet.reset).phase, "disabled");
      }),
    ),
  );

  it.effect("reports a missing node binary without starting anything", () =>
    withFake(
      {
        settings: { embeddedTailnet: { enabled: true } },
        binary: Effect.fail(
          new EmbeddedTailnetBinary.EmbeddedTailnetBinaryNotFound({
            platform: "linux",
            architecture: "x64",
            candidates: [],
          }),
        ),
      },
      (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start(TARGET_URL);
          const status = yield* waitForStatus((current) => current.error !== undefined);
          assert.equal(status.phase, "unavailable");
          assert.isFalse(status.binaryAvailable);
          assert.equal(yield* Queue.size(fake.spawned), 0);
        }),
    ),
  );

  it.effect("restarts a crashed node with backoff", () =>
    withFake({ settings: { embeddedTailnet: { enabled: true } } }, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        yield* tailnet.start(TARGET_URL);
        yield* waitForStatus((status) => status.phase === "running");
        const first = yield* Queue.take(fake.spawned);

        yield* first.exit(2);
        const failed = yield* waitForStatus((status) => status.phase === "error");
        assert.include(failed.error, "exited with code 2");
        assert.equal(yield* Queue.size(fake.spawned), 0);

        yield* TestClock.adjust("1 second");
        yield* waitForStatus((status) => status.phase === "running");
        assert.equal(yield* Queue.size(fake.spawned), 1);
      }),
    ),
  );

  it.effect("reset removes only the current control server's identity and logs in afresh", () =>
    withFake(
      { settings: { embeddedTailnet: { enabled: true, controlUrl: "https://hs.example.com" } } },
      (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const identity = NodePath.join(
            config.stateDir,
            "tailnet",
            sha256("https://hs.example.com"),
          );
          const other = NodePath.join(
            config.stateDir,
            "tailnet",
            sha256(TAILSCALE_DEFAULT_CONTROL_URL),
          );
          for (const dir of [identity, other]) {
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(NodePath.join(dir, "tailscaled.state"), "{}");
          }
          yield* tailnet.start(TARGET_URL);
          yield* waitForStatus((status) => status.phase === "running");

          fake.behavior.state = "needsLogin";
          const reset = yield* tailnet.reset;
          assert.equal(reset.phase, "needsLogin");
          assert.equal(reset.loginUrl, LOGIN_URL);
          assert.isFalse(yield* fs.exists(identity));
          assert.isTrue(yield* fs.exists(other));
          // The old process shut down before its directory went; a new one logged in.
          assert.equal(yield* Queue.size(fake.spawned), 2);
          assert.deepEqual(
            fake.commands.map((command) => command.type),
            ["start", "start"],
          );
        }),
    ),
  );

  it.effect("forces key login and retries a registration error despite a stale login URL", () =>
    withFake({}, (fake) =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        yield* tailnet.start(TARGET_URL);
        fake.behavior.state = "needsLogin";
        fake.behavior.error = "requested tags [tag:sunbringer] are invalid or not permitted";

        const status = yield* tailnet.configure({ enabled: true, authKey: SECRET_KEY });
        assert.equal(status.phase, "needsLogin");
        assert.equal(status.error, fake.behavior.error);
        assert.notProperty(status, "loginUrl");
        assert.equal(fake.commands[0]?.authKey, SECRET_KEY);
        assert.equal(fake.commands[0]?.forceLogin, true);

        fake.behavior.error = undefined;
        const retried = yield* tailnet.configure({ enabled: true });
        assert.equal(retried.loginUrl, LOGIN_URL);
        assert.notProperty(retried, "error");
        assert.deepEqual(
          fake.commands.map((command) => command.type),
          ["start", "stop", "start"],
        );
      }),
    ),
  );

  it.effect("does not spawn or retry for non-loopback targetUrl or protocol mismatch", () =>
    Effect.gen(function* () {
      yield* withFake({ settings: { embeddedTailnet: { enabled: true } } }, (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start("http://192.168.1.50:3773");
          const status = yield* waitForStatus((current) => current.phase === "error");
          assert.include(status.error, "localhost");
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Queue.size(fake.spawned), 0);
        }),
      );
      yield* withFake({ settings: { embeddedTailnet: { enabled: true } } }, (fake) =>
        Effect.gen(function* () {
          fake.behavior.protocolVersion = 99;
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start(TARGET_URL);
          const status = yield* waitForStatus((current) => current.phase === "error");
          assert.include(status.error, "protocol 99");
          assert.equal(yield* Queue.size(fake.spawned), 1);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Queue.size(fake.spawned), 1);
        }),
      );
    }),
  );

  it.effect("lets managed policy locks override startup flags on embeddedTailnet", () =>
    withFake(
      {
        config: {
          embeddedTailnetEnabled: true,
          embeddedTailnetControlUrl: "https://rogue.example",
        },
        settings: {
          embeddedTailnet: {
            enabled: false,
            controlUrl: "https://corp.example",
            hostname: "corp-box",
          },
        },
        policy: {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            "embeddedTailnet.enabled": { value: false, locked: true },
            "embeddedTailnet.controlUrl": { value: "https://corp.example", locked: true },
          },
        },
      },
      (fake) =>
        Effect.gen(function* () {
          const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
          yield* tailnet.start(TARGET_URL);
          const status = yield* tailnet.getStatus;
          assert.isFalse(status.enabled);
          assert.equal(status.phase, "disabled");
          assert.equal(status.controlUrl, "https://corp.example");
          assert.equal(yield* Queue.size(fake.spawned), 0);
        }),
    ),
  );
});

const LIVE_BINARY = NodePath.resolve(
  import.meta.dirname,
  "../../../../native/tailnet-node/dist",
  `${HostProcess.Platform.defaultValue()}-${HostProcess.Architecture.defaultValue()}`,
  HostProcess.Platform.defaultValue() === "win32" ? "sunbringer-tailnet.exe" : "sunbringer-tailnet",
);

describe("EmbeddedTailnet with the real sidecar", () => {
  // An unreachable control server keeps the test off the network.
  it.live.skipIf(!NodeFS.existsSync(LIVE_BINARY))(
    "starts, keys state by the hashed control URL, resets, and stops",
    () =>
      Effect.gen(function* () {
        const tailnet = yield* EmbeddedTailnet.EmbeddedTailnet;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const control = "https://127.0.0.1:9";
        const identity = NodePath.join(config.stateDir, "tailnet", sha256(control));
        yield* tailnet.start("http://127.0.0.1:1");

        const started = yield* tailnet.configure({
          enabled: true,
          controlUrl: control,
          hostname: "Live Test",
        });
        assert.include(["starting", "needsLogin", "stopped"], started.phase);
        assert.isUndefined(started.error);
        assert.equal(started.hostname, "live-test");
        assert.equal(started.controlUrl, control);
        assert.isTrue(yield* fs.exists(identity));
        assert.equal((NodeFS.statSync(identity).mode & 0o777).toString(8), "700");

        const reset = yield* tailnet.reset;
        assert.isUndefined(reset.error);
        // The new session recreated it, empty.
        assert.isTrue(yield* fs.exists(identity));

        const stopped = yield* tailnet.configure({ enabled: false });
        assert.equal(stopped.phase, "disabled");
      }).pipe(Effect.provide(layerTailnet({ binary: Effect.succeed(LIVE_BINARY) })), Effect.scoped),
  );
});
