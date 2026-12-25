// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises Node HTTP and filesystem boundaries.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type {
  EmbeddedTailnetConfigureInput,
  EmbeddedTailnetStatus,
} from "@t3tools/contracts/tailnet";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { resolveHostCliCommand } from "./invocation.ts";

const TAILNET_METHODS = [
  WS_METHODS.serverGetEmbeddedTailnetStatus,
  WS_METHODS.serverSubscribeEmbeddedTailnet,
  WS_METHODS.serverConfigureEmbeddedTailnet,
  WS_METHODS.serverResetEmbeddedTailnet,
] as const;
type TailnetRpc = Rpc.ExtractTag<
  RpcGroup.Rpcs<typeof WsRpcGroup>,
  (typeof TAILNET_METHODS)[number]
>;
// The CLI speaks the whole group; a server answering only these is enough to test it.
const TailnetRpcs = RpcGroup.make(
  ...([...WsRpcGroup.requests.values()].filter((rpc) =>
    (TAILNET_METHODS as ReadonlyArray<string>).includes(rpc._tag),
  ) as ReadonlyArray<TailnetRpc>),
);

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const LOGIN_URL = "https://hs.example.com/register/abc";
const NEEDS_LOGIN: EmbeddedTailnetStatus = {
  enabled: true,
  phase: "needsLogin",
  controlUrl: "https://hs.example.com",
  hostname: "build-box",
  loginUrl: LOGIN_URL,
  tailscaleIps: [],
  tags: [],
  tagged: false,
  port: 3773,
  binaryAvailable: true,
};

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const runCli = (
  args: ReadonlyArray<string>,
  options?: { readonly stdin?: string; readonly env?: Record<string, string> },
) =>
  runCliWith(args).pipe(
    Effect.provide(
      Stdio.layerTest({
        stdin:
          options?.stdin === undefined
            ? Stream.empty
            : Stream.make(new TextEncoder().encode(options.stdin)),
      }),
    ),
    Effect.exit,
    Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
      exit,
      output: lines.map(String).join("\n"),
    })),
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: options?.env ?? {} })),
        Layer.fresh(TestConsole.layer),
      ),
    ),
  );

const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "sunbringer-cli-tailnet-" });
  const userdata = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(userdata, { recursive: true });
  const settingsPath = path.join(userdata, "settings.json");
  // Opening the home may write other settings, so only what is read here matters.
  const readSettings = fs.exists(settingsPath).pipe(
    Effect.flatMap((exists) => (exists ? fs.readFileString(settingsPath) : Effect.succeed("{}"))),
    Effect.map((raw) => JSON.parse(raw) as Record<string, unknown>),
  );
  return { baseDir, userdata, settingsPath, readSettings };
});

/** A server for this home that answers the tailnet RPCs and records what it was asked. */
const withTailnetServer = Effect.fn(function* (
  baseDir: string,
  userdata: string,
  options?: {
    readonly holdOwnershipLock?: boolean;
    readonly advertisedEnvironmentId?: string;
  },
) {
  const configured: Array<EmbeddedTailnetConfigureInput> = [];
  const authorizations: Array<string | undefined> = [];
  const state = {
    configured,
    authorizations,
    status: NEEDS_LOGIN,
    updates: Array<EmbeddedTailnetStatus>(),
  };
  const localEnvironmentId = "env-local-tailnet-test";
  const advertisedEnvironmentId = options?.advertisedEnvironmentId ?? localEnvironmentId;
  // A real server migrates its SQLite state before holding the ownership lock.
  const cliConfig = yield* resolveCliAuthConfig(
    {
      baseDir: Option.some(baseDir),
      devUrl: Option.none(),
    },
    Option.none(),
    { quietLogs: true },
  );
  yield* Effect.void.pipe(
    Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(cliConfig)))),
  );
  const handlers = TailnetRpcs.toLayer({
    [WS_METHODS.serverGetEmbeddedTailnetStatus]: () => Effect.succeed(state.status),
    [WS_METHODS.serverSubscribeEmbeddedTailnet]: () => Stream.make(state.status, ...state.updates),
    [WS_METHODS.serverConfigureEmbeddedTailnet]: (input) =>
      Effect.sync(() => {
        configured.push(input);
        return { ...state.status, enabled: input.enabled };
      }),
    [WS_METHODS.serverResetEmbeddedTailnet]: () => Effect.succeed(NEEDS_LOGIN),
  });
  const wellKnownRoute = HttpRouter.add(
    "GET",
    WELL_KNOWN_ENVIRONMENT_PATH,
    HttpServerResponse.jsonUnsafe({
      environmentId: EnvironmentId.make(advertisedEnvironmentId),
      label: "Test Host",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { embeddedTailnet: true },
    }),
  );
  const server = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(
        wellKnownRoute,
        RpcServer.layerHttp({ group: TailnetRpcs, path: "/ws", protocol: "websocket" }).pipe(
          Layer.provide(handlers),
          Layer.provide(RpcAuthorization.layer([AuthAccessReadScope, AuthAccessWriteScope])),
          Layer.provide(RpcSerialization.layerJson),
        ),
      ),
      {
        disableListenLog: true,
        disableLogger: true,
        middleware: (effect) =>
          Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
            if (request.headers.authorization !== undefined) {
              authorizations.push(request.headers.authorization);
            }
            return effect;
          }),
      },
    ).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" }),
      ),
    ),
  );
  const address = Context.get(server, HttpServer.HttpServer).address;
  if (typeof address === "string" || !("port" in address)) {
    return yield* Effect.die("Expected a TCP address.");
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeStatePath = path.join(userdata, "server-runtime.json");
  yield* fs.writeFileString(path.join(userdata, "environment-id"), `${localEnvironmentId}\n`);
  if (options?.holdOwnershipLock !== false) {
    yield* ServerOwnership.holdServerOwnershipLock(runtimeStatePath);
  }
  yield* persistServerRuntimeState({
    path: runtimeStatePath,
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: address.port,
    }),
  });
  return state;
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCryptoLayer.layer,
    NetService.layer,
    FetchHttpClient.layer,
  ),
)("sunbringer tailnet", (it) => {
  it.effect("saves the setting when no server runs, keeping the rest of settings.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* makeHome;
      yield* fs.writeFileString(
        home.settingsPath,
        JSON.stringify({ defaultTheme: "dusk", embeddedTailnet: { hostname: "old" } }),
      );

      const up = yield* runCli([
        "tailnet",
        "up",
        "--base-dir",
        home.baseDir,
        "--control-url",
        "https://HS.example.com:443/",
        "--hostname",
        "build-box",
      ]);
      assert.isTrue(
        Exit.isSuccess(up.exit),
        Exit.isFailure(up.exit) ? String(up.exit.cause) : up.output,
      );
      assert.include(up.output, "Saved. Sunbringer joins the tailnet when it starts.");
      const check = yield* resolveHostCliCommand("tailnet status", ["--base-dir", home.baseDir]);
      assert.include(up.output, check.command);
      assert.deepEqual(yield* home.readSettings, {
        defaultTheme: "dusk",
        embeddedTailnet: {
          hostname: "build-box",
          enabled: true,
          controlUrl: "https://hs.example.com",
        },
      });

      const status = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir, "--json"]);
      assert.deepEqual(JSON.parse(status.output), {
        running: false,
        saved: { enabled: true, controlUrl: "https://hs.example.com", hostname: "build-box" },
      });

      const down = yield* runCli(["tailnet", "down", "--base-dir", home.baseDir]);
      assert.isTrue(Exit.isSuccess(down.exit), down.output);
      assert.deepEqual(yield* home.readSettings, {
        defaultTheme: "dusk",
        embeddedTailnet: {
          hostname: "build-box",
          enabled: false,
          controlUrl: "https://hs.example.com",
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an invalid control server and an auth key with no server to take it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* makeHome;
      const invalid = yield* runCli([
        "tailnet",
        "up",
        "--base-dir",
        home.baseDir,
        "--control-url",
        "http://hs.example.com",
      ]);
      assert.isTrue(Exit.isFailure(invalid.exit));

      const secret = "tskey-auth-never-saved";
      const keyed = yield* runCli(
        ["tailnet", "up", "--base-dir", home.baseDir, "--auth-key-stdin"],
        { stdin: `${secret}\n` },
      );
      assert.isTrue(Exit.isFailure(keyed.exit));
      assert.include(
        String(Exit.isFailure(keyed.exit) ? keyed.exit.cause : ""),
        "Start Sunbringer first",
      );
      assert.notInclude(keyed.output, secret);
      assert.notProperty(yield* home.readSettings, "embeddedTailnet");
      assert.notInclude(
        yield* fs
          .exists(home.settingsPath)
          .pipe(
            Effect.flatMap((exists) =>
              exists ? fs.readFileString(home.settingsPath) : Effect.succeed(""),
            ),
          ),
        secret,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reset forgets only the saved control server's identity when no server runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeHome;
      yield* fs.writeFileString(
        home.settingsPath,
        JSON.stringify({ embeddedTailnet: { controlUrl: "https://hs.example.com" } }),
      );
      const tailnetDir = path.join(home.userdata, "tailnet");
      const headscale = path.join(tailnetDir, sha256("https://hs.example.com"));
      const tailscale = path.join(tailnetDir, sha256("https://controlplane.tailscale.com"));
      yield* fs.makeDirectory(headscale, { recursive: true });
      yield* fs.makeDirectory(tailscale, { recursive: true });

      const reset = yield* runCli(["tailnet", "reset", "--base-dir", home.baseDir]);
      assert.isTrue(Exit.isSuccess(reset.exit), reset.output);
      assert.include(reset.output, "https://hs.example.com");
      assert.isFalse(yield* fs.exists(headscale));
      assert.isTrue(yield* fs.exists(tailscale));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses offline writes that conflict with locked managed policy settings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeHome;
      const policyPath = path.join(home.baseDir, "managed-policy.json");
      yield* fs.writeFileString(
        policyPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            "embeddedTailnet.enabled": { value: false, locked: true },
          },
        }),
      );

      const up = yield* runCli(["tailnet", "up", "--base-dir", home.baseDir], {
        env: { SUNBRINGER_DEV_MANAGED_POLICY_PATH: policyPath },
      });
      assert.isTrue(Exit.isFailure(up.exit));
      assert.include(
        String(Exit.isFailure(up.exit) ? up.exit.cause : ""),
        '"embeddedTailnet.enabled" is locked by policy',
      );
      assert.notProperty(yield* home.readSettings, "embeddedTailnet");
    }).pipe(Effect.scoped),
  );
});

// Real sockets, so the CLI's timeouts run on the real clock.
it.live(
  "goes through the running server, which gets the stdin key and shows the sign-in link",
  () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const server = yield* withTailnetServer(home.baseDir, home.userdata);
      const secret = "tskey-auth-from-stdin";

      const up = yield* runCli(
        [
          "tailnet",
          "up",
          "--base-dir",
          home.baseDir,
          "--hostname",
          "build-box",
          "--auth-key-stdin",
        ],
        { stdin: `  ${secret}\n` },
      );
      assert.isTrue(
        Exit.isSuccess(up.exit),
        Exit.isFailure(up.exit) ? String(up.exit.cause) : up.output,
      );
      assert.deepEqual(server.configured, [
        { enabled: true, hostname: "build-box", authKey: secret },
      ]);
      assert.include(up.output, "needs sign-in");
      assert.include(up.output, LOGIN_URL);
      assert.notInclude(up.output, secret);
      assert.match(server.authorizations[0] ?? "", /^Bearer \S+$/);
      // The server owns the setting; the CLI wrote nothing itself.
      assert.notProperty(yield* home.readSettings, "embeddedTailnet");

      const status = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir, "--json"]);
      assert.deepEqual(JSON.parse(status.output), { running: true, status: NEEDS_LOGIN });

      const { loginUrl: _loginUrl, ...node } = NEEDS_LOGIN;
      const error = "requested tags [tag:sunbringer] are invalid or not permitted";
      server.status = { ...node, error };
      const rejected = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir]);
      assert.include(rejected.output, error);
      assert.include(rejected.output, "tailnet up --base-dir");
      assert.include(rejected.output, "tailnet status --base-dir");
      assert.include(rejected.output, home.baseDir);
      assert.notInclude(rejected.output, LOGIN_URL);

      server.status = node;
      server.updates.push(NEEDS_LOGIN);
      const retried = yield* runCli(["tailnet", "up", "--base-dir", home.baseDir]);
      assert.include(retried.output, LOGIN_URL);

      server.status = { ...node, phase: "running", tailscaleIps: ["100.64.0.7"] };
      const pair = yield* resolveHostCliCommand("pair", ["--base-dir", home.baseDir]);
      const untagged = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir]);
      assert.include(untagged.output, "100.64.0.7");
      assert.include(untagged.output, String(server.status.port));
      assert.include(untagged.output, pair.command);
      assert.include(untagged.output, "Add environment → Tailscale");
      assert.include(untagged.output, "same Tailscale account");
      assert.include(untagged.output, "tag:sunbringer");

      server.status = { ...server.status, tags: ["tag:build"] };
      const other = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir]);
      assert.notInclude(other.output, "same Tailscale account");
      assert.notInclude(other.output, "Add environment → Tailscale");
      assert.include(other.output, "tag:sunbringer");
      assert.include(other.output, String(server.status.port));

      server.status = {
        ...server.status,
        tagged: true,
        tags: ["tag:build", "tag:sunbringer"],
        managedByEnv: true,
      };
      const tagged = yield* runCli(["tailnet", "status", "--base-dir", home.baseDir]);
      assert.include(tagged.output, "Add environment → Tailscale");
      assert.notInclude(tagged.output, "same Tailscale account");
      assert.include(tagged.output, pair.command);
      const service = yield* resolveHostCliCommand("up", ["--base-dir", home.baseDir]);
      assert.include(tagged.output, service.command);

      const down = yield* runCli(["tailnet", "down", "--base-dir", home.baseDir]);
      assert.isTrue(Exit.isSuccess(down.exit), down.output);
      assert.deepEqual(server.configured.at(-1), { enabled: false });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCryptoLayer.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);

it.live(
  "does not mint or send a bearer token when ownership lock is unheld or environment ID mismatches",
  () =>
    Effect.gen(function* () {
      const staleHome = yield* makeHome;
      const staleServer = yield* withTailnetServer(staleHome.baseDir, staleHome.userdata, {
        holdOwnershipLock: false,
      });
      const staleStatus = yield* runCli([
        "tailnet",
        "status",
        "--base-dir",
        staleHome.baseDir,
        "--json",
      ]);
      assert.isTrue(Exit.isSuccess(staleStatus.exit), staleStatus.output);
      assert.deepEqual(JSON.parse(staleStatus.output).running, false);
      assert.deepEqual(staleServer.authorizations, []);

      const mismatchHome = yield* makeHome;
      const mismatchServer = yield* withTailnetServer(mismatchHome.baseDir, mismatchHome.userdata, {
        holdOwnershipLock: true,
        advertisedEnvironmentId: "env-someone-else",
      });
      const mismatchStatus = yield* runCli([
        "tailnet",
        "status",
        "--base-dir",
        mismatchHome.baseDir,
      ]);
      assert.isTrue(Exit.isFailure(mismatchStatus.exit));
      assert.include(
        String(Exit.isFailure(mismatchStatus.exit) ? mismatchStatus.exit.cause : ""),
        "TailnetServerUnreachableError",
      );
      assert.deepEqual(mismatchServer.authorizations, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCryptoLayer.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);
