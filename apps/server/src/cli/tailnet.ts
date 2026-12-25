import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import {
  type EmbeddedTailnetConfigureInput,
  type EmbeddedTailnetStatus,
  EMBEDDED_TAILNET_SERVICE_TAG,
} from "@t3tools/contracts/tailnet";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  embeddedTailnetIdentityDir,
  normalizeEmbeddedTailnetControlUrl,
  publicEmbeddedTailnetControlUrl,
} from "../tailnet/controlUrl.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";
import { readSettingsObject, updateSettingsFile } from "./theme.ts";

export class TailnetServerUnreachableError extends Schema.TaggedError<TailnetServerUnreachableError>()(
  "TailnetServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The Sunbringer server at ${this.origin} is running but did not answer, so nothing was changed. Retry, or restart the server and retry.`;
  }
}

export class TailnetAuthKeyNeedsServerError extends Schema.TaggedError<TailnetAuthKeyNeedsServerError>()(
  "TailnetAuthKeyNeedsServerError",
  {},
) {
  override get message(): string {
    return "Start Sunbringer first. The auth key goes to the running server once and is never saved.";
  }
}

export class TailnetServerStartedError extends Schema.TaggedError<TailnetServerStartedError>()(
  "TailnetServerStartedError",
  {},
) {
  override get message(): string {
    return "A Sunbringer server started while this ran, so nothing was changed. Run the command again.";
  }
}

// The scope revokes the session; the TTL bounds it if that never runs.
const SESSION_TTL = Duration.minutes(2);
const REQUEST_TIMEOUT = Duration.seconds(30);
// Long enough for a first sign-in link or a key login; status shows anything slower.
const SETTLE_TIMEOUT = Duration.seconds(20);

interface SavedTailnet {
  readonly enabled: boolean;
  readonly controlUrl: string;
  readonly hostname: string;
}

const readSaved = Effect.fn("cli.tailnet.read_saved")(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const { settings } = yield* readSettingsObject(settingsPath);
  const saved = Predicate.isObject(settings.embeddedTailnet) ? settings.embeddedTailnet : {};
  const text = (key: string) =>
    Predicate.hasProperty(saved, key) && Predicate.isString(saved[key]) ? saved[key].trim() : "";
  return {
    enabled: Predicate.hasProperty(saved, "enabled") && saved.enabled === true,
    controlUrl: text("controlUrl"),
    hostname: text("hostname"),
  } satisfies SavedTailnet;
});

/** service.env entries that pin built-in Tailscale for the background service. */
const readServicePins = Effect.fn("cli.tailnet.read_service_pins")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  return Object.keys(entries).filter((key) => key.startsWith("SUNBRINGER_TAILNET"));
});

type TailnetClient = RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>;

const isUnanswered = (
  error: unknown,
): error is RpcClientError.RpcClientError | Cause.TimeoutError =>
  Predicate.isTagged(error, "RpcClientError") || Cause.isTimeoutError(error);

/** Whether this home's server runs the built-in node, as far as its files say. */
export const embeddedTailnetConfigured = Effect.fn("cli.tailnet.configured")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  // Parsed as the server parses it.
  const pinned = yield* Config.Boolean("SUNBRINGER_TAILNET")
    .pipe(Config.option)
    .parse(ConfigProvider.fromEnv({ env: entries }));
  return Option.isSome(pinned) ? pinned.value : (yield* readSaved()).enabled;
});

const tailnetRpcProtocol = (origin: string, token: string) => {
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return RpcClient.layerProtocolSocket({
    retryTransientErrors: false,
    retryPolicy: Schedule.recurs(0),
  }).pipe(
    Layer.provide(
      Socket.layerWebSocket(url.toString(), {
        openTimeout: Duration.seconds(10),
        headers: { authorization: `Bearer ${token}` },
      }),
    ),
    Layer.provide(NodeSocket.layerWebSocketConstructor),
    Layer.provide(RpcSerialization.layerJson),
  );
};

const PROBE_TIMEOUT = Duration.seconds(5);
const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";

const readPersistedEnvironmentId = Effect.fn("cli.tailnet.read_environment_id")(function* (
  environmentIdPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(environmentIdPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return undefined;
  const raw = yield* fs.readFileString(environmentIdPath).pipe(
    Effect.map((value) => value.trim()),
    Effect.orElseSucceed(() => ""),
  );
  return raw.length > 0 ? raw : undefined;
});

/**
 * Confirms `origin` answers as this home's Sunbringer environment before minting or sending a
 * bearer session token.
 */
const verifyRunningEnvironment = Effect.fn("cli.tailnet.verify_running_environment")(function* (
  origin: string,
  expectedEnvironmentId: string,
) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(new URL(WELL_KNOWN_ENVIRONMENT_PATH, origin).toString());
  const descriptor = yield* client
    .execute(request)
    .pipe(
      Effect.timeout(PROBE_TIMEOUT),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.option,
    );
  return (
    Option.isSome(descriptor) &&
    descriptor.value.environmentId === expectedEnvironmentId &&
    descriptor.value.capabilities.embeddedTailnet === true
  );
});

/**
 * Runs `use` against the running server for this home, signed in as a short-lived session that
 * may see the sign-in link. `None` when no server runs.
 */
const withRunningServer = Effect.fn("cli.tailnet.with_running_server")(function* <A, E, R>(
  use: (client: TailnetClient) => Effect.Effect<A, E, R>,
) {
  const { serverRuntimeStatePath, environmentIdPath } = yield* ServerConfig.ServerConfig;
  // A recycled PID does not hold the SQLite ownership lock; fall back offline without probing.
  if (!ServerOwnership.isServerOwnershipHeld(serverRuntimeStatePath)) {
    return Option.none<A>();
  }
  const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
  if (Option.isNone(running)) return Option.none<A>();
  const { origin } = running.value;
  const expectedEnvironmentId = yield* readPersistedEnvironmentId(environmentIdPath);
  const verified =
    expectedEnvironmentId !== undefined &&
    (yield* verifyRunningEnvironment(origin, expectedEnvironmentId));
  if (!verified) {
    return yield* new TailnetServerUnreachableError({
      origin,
      cause: new Error("Origin did not answer as this Sunbringer environment."),
    });
  }
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* Effect.gen(function* () {
    const session = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes: [AuthAccessReadScope, AuthAccessWriteScope],
        subject: "cli",
        label: "sunbringer tailnet",
        ttl: SESSION_TTL,
      }),
      ({ sessionId }) =>
        environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    // Built in this scope: a layer provided to `make` alone would close the socket on return.
    const protocol = yield* Layer.build(tailnetRpcProtocol(origin, session.token));
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    return Option.some(yield* use(client));
  }).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.catchIf(isUnanswered, (cause) =>
      Effect.fail(new TailnetServerUnreachableError({ origin, cause })),
    ),
    Effect.scoped,
  );
});

/** Holds the ownership lock, so no server starts while a local change lands. */
const withoutServer = <A, E, R>(change: Effect.Effect<A, E, R>) =>
  Effect.flatMap(ServerConfig.ServerConfig, ({ serverRuntimeStatePath }) =>
    ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
      Effect.provide(ProcessRunner.layer),
      Effect.catchTags({
        ServerAlreadyRunningError: () => Effect.fail(new TailnetServerStartedError()),
      }),
      Effect.andThen(change),
      Effect.scoped,
    ),
  );

const PHASE_LABELS: Record<EmbeddedTailnetStatus["phase"], string> = {
  disabled: "off",
  unavailable: "unavailable · this install has no built-in node",
  starting: "starting",
  needsLogin: "needs sign-in",
  needsApproval: "waiting for an admin to approve this machine",
  running: "running",
  stopped: "stopped",
  error: "error",
};

const controlLabel = (controlUrl: string) => controlUrl || "tailscale.com";

const formatRows = (rows: ReadonlyArray<readonly [string, string | undefined]>) =>
  rows.flatMap(([label, value]) => (value ? [`  ${label.padEnd(14)}${value}`] : []));

const serviceHint = Effect.fn("cli.tailnet.service_hint")(function* (
  baseDir: Option.Option<string>,
) {
  const up = yield* resolveHostCliHint("up", baseDir);
  return `For the background service, run \`${up} --tailnet\` or \`${up} --no-tailnet\`.`;
});

const printStatus = Effect.fn("cli.tailnet.print_status")(function* (
  status: EmbeddedTailnetStatus,
  baseDir: Option.Option<string>,
) {
  const rows = formatRows([
    ["Status", PHASE_LABELS[status.phase]],
    ["Machine", status.magicDnsName ?? status.hostname],
    ["Control", controlLabel(status.controlUrl)],
    ["Tailnet", status.tailnetName],
    ["Addresses", status.tailscaleIps.join(", ")],
    ["Tags", status.tags.join(", ")],
    ["Sign in", status.loginUrl],
    ["Error", status.error],
  ]);
  const notes: Array<string> = [];
  if (status.phase === "needsLogin") {
    if (status.loginUrl !== undefined) {
      notes.push("Open the sign-in link to add this machine to your tailnet.");
    } else if (status.error !== undefined && !status.managedByEnv) {
      const retry = yield* resolveHostCliHint("tailnet up", baseDir);
      const check = yield* resolveHostCliHint("tailnet status", baseDir);
      notes.push(
        `Run \`${retry}\` to retry. If the sign-in link is still pending, run \`${check}\`.`,
      );
    }
  }
  if (status.phase === "running") {
    const pair = yield* resolveHostCliHint("pair", baseDir);
    notes.push(`Run \`${pair}\` for a one-time pairing code.`);
    if (status.tagged || status.tags.length === 0) {
      const signIn = status.tagged
        ? "Sign in with an account on this tailnet that can reach this server."
        : "Sign in to this tailnet with the same Tailscale account as this server.";
      notes.push(
        `On your phone, open Add environment → Tailscale in Sunbringer. ${signIn} Select and verify this environment, then enter the code.`,
      );
      if (!status.tagged) {
        notes.push(
          `To use a different account on this tailnet, assign ${EMBEDDED_TAILNET_SERVICE_TAG} to this server.`,
        );
      }
    } else {
      notes.push(
        `The mobile app can't discover this server with its current tags. Add ${EMBEDDED_TAILNET_SERVICE_TAG} to enable discovery.`,
      );
    }
    notes.push(
      `Your tailnet policy must allow TCP port ${status.port}. A device already on this tailnet can connect directly to this machine's Tailscale address on that port.`,
    );
  }
  if (status.managedByEnv) {
    notes.push(
      `Startup flags or SUNBRINGER_TAILNET variables control this setting. ${yield* serviceHint(baseDir)}`,
    );
  }
  yield* Console.log(
    ["Built-in Tailscale", ...rows, ...(notes.length > 0 ? ["", ...notes] : [])].join("\n"),
  );
});

const formatSaved = (saved: SavedTailnet, pins: ReadonlyArray<string>) =>
  [
    "Built-in Tailscale",
    ...formatRows([
      ["Status", `Sunbringer is not running · saved setting ${saved.enabled ? "on" : "off"}`],
      ["Machine", saved.hostname || "named after this machine"],
      ["Control", controlLabel(saved.controlUrl)],
    ]),
    ...(pins.length > 0
      ? ["", `service.env sets ${pins.join(", ")}, which the background service uses instead.`]
      : []),
  ].join("\n");

/** `sunbringer tailnet status --json`, for scripts and agents. */
const liveJson = (status: EmbeddedTailnetStatus) =>
  JSON.stringify({ running: true, status }, null, 2);
const savedJson = (saved: SavedTailnet) => JSON.stringify({ running: false, saved }, null, 2);

const warnServicePins = Effect.fn("cli.tailnet.warn_service_pins")(function* (
  baseDir: Option.Option<string>,
) {
  const pins = yield* readServicePins();
  if (pins.length > 0) {
    yield* Console.warn(
      `service.env overrides this setting with ${pins.join(", ")}. ${yield* serviceHint(baseDir)}`,
    );
  }
});

/** Runs a subcommand with what it needs to reach the server or change files in this home. */
const runTailnet = Effect.fn("cli.tailnet.run")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: Effect.Effect<A, E, R>,
  options?: { readonly quietLogs?: boolean },
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: options?.quietLogs ?? true,
  });
  return yield* run.pipe(
    Effect.provide(
      Layer.mergeAll(EnvironmentAuth.layerRuntime, ManagedPolicy.layer, FetchHttpClient.layer).pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const hasSettled = (status: EmbeddedTailnetStatus) =>
  status.phase !== "starting" &&
  (status.phase !== "needsLogin" || status.loginUrl !== undefined || status.error !== undefined);

/** Waits briefly for a sign-in link or the tailnet address after a change. */
const settle = (client: TailnetClient, status: EmbeddedTailnetStatus) =>
  hasSettled(status)
    ? Effect.succeed(status)
    : client[WS_METHODS.serverSubscribeEmbeddedTailnet]({}).pipe(
        Stream.filter(hasSettled),
        Stream.runHead,
        Effect.timeoutOption(SETTLE_TIMEOUT),
        Effect.map((next) => Option.getOrElse(Option.flatten(next), () => status)),
      );

const configure = Effect.fn("cli.tailnet.configure")(function* (
  input: EmbeddedTailnetConfigureInput,
  baseDir: Option.Option<string>,
) {
  if (input.controlUrl !== undefined) {
    const normalized = normalizeEmbeddedTailnetControlUrl(input.controlUrl);
    if (Result.isFailure(normalized)) {
      return yield* new CliError.UserError({
        cause: "control-url",
        userMessage: `--control-url is invalid. ${normalized.failure}`,
      });
    }
    input = { ...input, controlUrl: publicEmbeddedTailnetControlUrl(normalized.success) };
  }
  const viaServer = yield* withRunningServer((client) =>
    client[WS_METHODS.serverConfigureEmbeddedTailnet](input).pipe(
      Effect.flatMap((status) => settle(client, status)),
    ),
  );
  if (Option.isSome(viaServer)) {
    return yield* printStatus(viaServer.value, baseDir);
  }

  if (input.authKey !== undefined) return yield* new TailnetAuthKeyNeedsServerError();
  const policy = yield* ManagedPolicy.ManagedPolicy;
  if (input.enabled && !ManagedLimits.allowsRemoteClients(policy)) {
    return yield* ManagedLimits.refuseRemoteClients(
      policy,
      "so built-in Tailscale cannot be turned on",
    );
  }
  yield* ManagedLimits.checkEmbeddedTailnetPolicyLocks(policy, {
    enabled: input.enabled,
    ...(input.controlUrl === undefined ? {} : { controlUrl: input.controlUrl }),
    ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
  });
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  yield* withoutServer(
    updateSettingsFile(settingsPath, (settings) => ({
      ...settings,
      embeddedTailnet: {
        ...(Predicate.isObject(settings.embeddedTailnet) ? settings.embeddedTailnet : {}),
        enabled: input.enabled,
        ...(input.controlUrl === undefined ? {} : { controlUrl: input.controlUrl }),
        ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
      },
    })),
  );
  yield* warnServicePins(baseDir);
  yield* Console.log(
    input.enabled
      ? `Saved. Sunbringer joins the tailnet when it starts. Then run \`${yield* resolveHostCliHint("tailnet status", baseDir)}\` for the sign-in link.`
      : "Saved. Built-in Tailscale stays off.",
  );
});

const readAuthKey = Effect.fn("cli.tailnet.read_auth_key")(function* () {
  const stdio = yield* Stdio.Stdio;
  const key = (yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)).trim();
  if (key.length === 0) {
    return yield* new CliError.UserError({
      cause: "auth-key-stdin",
      userMessage: "--auth-key-stdin read no key. Pipe it in, for example from a password manager.",
    });
  }
  return key;
});

const statusCommand = Command.make("status", {
  ...authLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the status as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show the built-in Tailscale node: its sign-in link, tailnet addresses, and tags.",
  ),
  Command.withHandler((flags) =>
    runTailnet(
      flags,
      Effect.gen(function* () {
        const live = yield* withRunningServer((client) =>
          client[WS_METHODS.serverGetEmbeddedTailnetStatus]({}),
        );
        if (Option.isSome(live)) {
          if (flags.json) return yield* Console.log(liveJson(live.value));
          return yield* printStatus(live.value, flags.baseDir);
        }
        const saved = yield* readSaved();
        if (flags.json) {
          return yield* Console.log(savedJson(saved));
        }
        yield* Console.log(formatSaved(saved, yield* readServicePins()));
      }),
      { quietLogs: flags.json },
    ),
  ),
);

const upCommand = Command.make("up", {
  ...authLocationFlags,
  controlUrl: Flag.String("control-url").pipe(
    Flag.withDescription(
      "HTTPS origin of a Headscale control server. An empty value goes back to Tailscale.",
    ),
    Flag.optional,
  ),
  hostname: Flag.String("hostname").pipe(
    Flag.withDescription(
      "Machine name on the tailnet. An empty value names it after this machine.",
    ),
    Flag.optional,
  ),
  authKeyStdin: Flag.Boolean("auth-key-stdin").pipe(
    Flag.withDescription(
      `Read a Tailscale or Headscale auth key from standard input. The key is used once and never saved. For built-in mobile pairing, use an untagged key for the same account or a key with ${EMBEDDED_TAILNET_SERVICE_TAG} for access across accounts.`,
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Turn on the built-in Tailscale node, so devices on your tailnet can reach Sunbringer.",
  ),
  Command.withExamples([
    { command: "sunbringer tailnet up", description: "Join with a sign-in link." },
    {
      command: "sunbringer tailnet up --control-url https://headscale.example.com",
      description: "Join a Headscale tailnet.",
    },
    {
      command: "pass show tailscale/sunbringer | sunbringer tailnet up --auth-key-stdin",
      description: "Join with an auth key, without a browser.",
    },
  ]),
  Command.withHandler((flags) =>
    runTailnet(
      flags,
      Effect.gen(function* () {
        const authKey = flags.authKeyStdin ? yield* readAuthKey() : undefined;
        yield* configure(
          {
            enabled: true,
            ...Option.match(flags.controlUrl, {
              onNone: () => ({}),
              onSome: (controlUrl) => ({ controlUrl: controlUrl.trim() }),
            }),
            ...Option.match(flags.hostname, {
              onNone: () => ({}),
              onSome: (hostname) => ({ hostname: hostname.trim() }),
            }),
            ...(authKey === undefined ? {} : { authKey }),
          },
          flags.baseDir,
        );
      }),
    ),
  ),
);

const downCommand = Command.make("down", { ...authLocationFlags }).pipe(
  Command.withDescription("Turn off the built-in Tailscale node. It keeps its identity."),
  Command.withHandler((flags) => runTailnet(flags, configure({ enabled: false }, flags.baseDir))),
);

const resetCommand = Command.make("reset", { ...authLocationFlags }).pipe(
  Command.withDescription(
    "Forget this machine's identity on the current control server. It signs in again as a new machine.",
  ),
  Command.withHandler((flags) =>
    runTailnet(
      flags,
      Effect.gen(function* () {
        const viaServer = yield* withRunningServer((client) =>
          client[WS_METHODS.serverResetEmbeddedTailnet]({}),
        );
        if (Option.isSome(viaServer)) {
          return yield* printStatus(viaServer.value, flags.baseDir);
        }
        const config = yield* ServerConfig.ServerConfig;
        const { baseDir } = config;
        const { entries } = yield* CliService.readServiceEnv(baseDir);
        const saved = yield* readSaved();
        const control = normalizeEmbeddedTailnetControlUrl(
          config.embeddedTailnetControlUrl ??
            entries.SUNBRINGER_TAILNET_CONTROL_URL ??
            saved.controlUrl,
        );
        if (Result.isFailure(control)) {
          return yield* new CliError.UserError({
            cause: "control-url",
            userMessage: `The saved control server is invalid. ${control.failure}`,
          });
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const identity = yield* embeddedTailnetIdentityDir(
          path.join(config.stateDir, "tailnet"),
          control.success,
        );
        yield* withoutServer(fs.remove(identity, { recursive: true, force: true }));
        yield* Console.log(
          `Forgot this machine's identity on ${controlLabel(publicEmbeddedTailnetControlUrl(control.success))}. It signs in again when Sunbringer starts.`,
        );
      }),
    ),
  ),
);

export const tailnetCommand = Command.make("tailnet").pipe(
  Command.withDescription(
    "Join a Tailscale or Headscale tailnet with Sunbringer's built-in node, without installing Tailscale.",
  ),
  Command.withSubcommands([statusCommand, upCommand, downCommand, resetCommand]),
);
