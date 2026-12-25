/**
 * Joins this server to a Tailscale or Headscale tailnet through the `sunbringer-tailnet` sidecar,
 * which forwards tailnet port 3773 to the loopback listener. One mutex-guarded reconcile owns the
 * sidecar, so startup, setting changes, configure, reset, and crash recovery converge on one state.
 */
import {
  DEFAULT_EMBEDDED_TAILNET_SETTINGS,
  EMBEDDED_TAILNET_SERVICE_PORT,
  type EmbeddedTailnetConfigureInput,
  type EmbeddedTailnetNodePhase,
  type EmbeddedTailnetSettingsPatch,
  type EmbeddedTailnetStatus,
} from "@t3tools/contracts/tailnet";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ndjson from "effect/encoding/Ndjson";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";
import {
  embeddedTailnetIdentityDir,
  normalizeEmbeddedTailnetControlUrl,
  publicEmbeddedTailnetControlUrl,
  sanitizeEmbeddedTailnetHostname,
} from "./controlUrl.ts";
import * as EmbeddedTailnetBinary from "./EmbeddedTailnetBinary.ts";

const SIDECAR_PROTOCOL_VERSION = 1;
const HANDSHAKE_TIMEOUT = Duration.seconds(10);
// tsnet opens its state and listener before answering; logging in happens after.
const START_TIMEOUT = Duration.seconds(30);
const COMMAND_TIMEOUT = Duration.seconds(10);
const INITIAL_RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 60_000;
// A node that ran this long before failing starts its backoff over.
const STABLE_RUN_MS = 60_000;
const MAX_ERROR_LENGTH = 300;

export class EmbeddedTailnetInvalidControlUrlError extends Schema.TaggedError<EmbeddedTailnetInvalidControlUrlError>()(
  "EmbeddedTailnetInvalidControlUrlError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class EmbeddedTailnetManagedByEnvironmentError extends Schema.TaggedError<EmbeddedTailnetManagedByEnvironmentError>()(
  "EmbeddedTailnetManagedByEnvironmentError",
  {},
) {
  override get message(): string {
    return "Built-in Tailscale is set by this server's startup flags or SUNBRINGER_TAILNET environment variables. Change those and restart the server.";
  }
}

export class EmbeddedTailnetSettingsError extends Schema.TaggedError<EmbeddedTailnetSettingsError>()(
  "EmbeddedTailnetSettingsError",
  {
    operation: Schema.Literals(["read", "write"]),
    reason: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.reason !== undefined) return this.reason;
    return this.operation === "read"
      ? "Could not read the built-in Tailscale settings."
      : "Could not save the built-in Tailscale settings.";
  }
}

export class EmbeddedTailnetResetError extends Schema.TaggedError<EmbeddedTailnetResetError>()(
  "EmbeddedTailnetResetError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove the built-in Tailscale node identity.";
  }
}

export type EmbeddedTailnetServiceError =
  | EmbeddedTailnetInvalidControlUrlError
  | EmbeddedTailnetManagedByEnvironmentError
  | EmbeddedTailnetSettingsError
  | EmbeddedTailnetResetError
  | ManagedLimits.ManagedPolicyRefusedError;

class SidecarSpawnError extends Schema.TaggedError<SidecarSpawnError>()("SidecarSpawnError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The built-in Tailscale node could not be started.";
  }
}

class SidecarHandshakeError extends Schema.TaggedError<SidecarHandshakeError>()(
  "SidecarHandshakeError",
  { receivedVersion: Schema.optionalKey(Schema.Number) },
) {
  override get message(): string {
    return this.receivedVersion === undefined
      ? "The built-in Tailscale node did not answer."
      : `The built-in Tailscale node speaks protocol ${this.receivedVersion}, not ${SIDECAR_PROTOCOL_VERSION}. Reinstall Sunbringer.`;
  }
}

class SidecarCommandError extends Schema.TaggedError<SidecarCommandError>()("SidecarCommandError", {
  command: Schema.Literals(["start", "stop"]),
  /** The sidecar's own error text, which it keeps free of keys. */
  reason: Schema.String,
}) {
  override get message(): string {
    return `The built-in Tailscale node could not ${this.command}: ${this.reason}`;
  }
}

class SidecarCommandTimeoutError extends Schema.TaggedError<SidecarCommandTimeoutError>()(
  "SidecarCommandTimeoutError",
  { command: Schema.Literals(["start", "stop"]), timeoutMs: Schema.Number },
) {
  override get message(): string {
    return `The built-in Tailscale node did not answer '${this.command}' within ${Math.round(this.timeoutMs / 1000)}s.`;
  }
}

class SidecarExitedError extends Schema.TaggedError<SidecarExitedError>()("SidecarExitedError", {
  exitCode: Schema.optionalKey(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.exitCode === undefined
      ? "The built-in Tailscale node stopped unexpectedly."
      : `The built-in Tailscale node exited with code ${this.exitCode}.`;
  }
}

type SidecarError =
  | SidecarSpawnError
  | SidecarHandshakeError
  | SidecarCommandError
  | SidecarCommandTimeoutError
  | SidecarExitedError;

const SidecarStatus = Schema.Struct({
  state: Schema.Literals(["stopped", "starting", "needsLogin", "needsApproval", "running"]),
  controlUrl: Schema.String,
  hostname: Schema.optionalKey(Schema.String),
  loginUrl: Schema.optionalKey(Schema.String),
  magicDnsName: Schema.optionalKey(Schema.String),
  tailscaleIps: Schema.Array(Schema.String),
  tags: Schema.Array(Schema.String),
  tagged: Schema.Boolean,
  tailnetName: Schema.optionalKey(Schema.String),
  port: Schema.Number,
  error: Schema.optionalKey(Schema.String),
});
type SidecarStatus = typeof SidecarStatus.Type;

const SidecarEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("hello"), protocolVersion: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("response"),
    id: Schema.String,
    ok: Schema.Boolean,
    status: Schema.optionalKey(SidecarStatus),
    error: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("status"), status: SidecarStatus }),
]);
const decodeSidecarEvent = Schema.decodeUnknownEffect(SidecarEvent);
const encodeSidecarCommand = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      type: Schema.Literals(["start", "stop"]),
      stateDir: Schema.optionalKey(Schema.String),
      controlUrl: Schema.optionalKey(Schema.String),
      hostname: Schema.optionalKey(Schema.String),
      targetUrl: Schema.optionalKey(Schema.String),
      authKey: Schema.optionalKey(Schema.String),
      forceLogin: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

interface StartCommand {
  readonly type: "start";
  readonly stateDir: string;
  readonly controlUrl: string;
  readonly hostname: string;
  readonly targetUrl: string;
}

type SidecarCommand = StartCommand | { readonly type: "stop" };

interface SidecarProcess {
  readonly id: number;
  readonly scope: Scope.Closeable;
  readonly startedAt: number;
  readonly request: (
    command: SidecarCommand,
    options?: {
      readonly authKey?: Redacted.Redacted<string> | undefined;
      readonly forceLogin?: boolean | undefined;
    },
  ) => Effect.Effect<SidecarStatus, SidecarError>;
}

/** Read-only clients must not see a login URL: it would let them enroll this server elsewhere. */
export const withoutEmbeddedTailnetLoginUrl = ({
  loginUrl: _loginUrl,
  ...status
}: EmbeddedTailnetStatus): EmbeddedTailnetStatus => status;

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

const boundedError = (message: string) => {
  const trimmed = message.trim();
  return trimmed.length > MAX_ERROR_LENGTH ? `${trimmed.slice(0, MAX_ERROR_LENGTH - 1)}…` : trimmed;
};

interface Desired {
  readonly enabled: boolean;
  /** What status shows: empty for Tailscale. */
  readonly controlUrl: string;
  /** What the sidecar is sent and hashes, or why the saved URL is unusable. */
  readonly control: Result.Result<string, string>;
  readonly hostname: string;
  readonly managedByEnv: boolean;
}

const baseStatus = (
  desired: Desired,
  binaryAvailable: boolean,
  phase: EmbeddedTailnetNodePhase,
  error?: string,
): EmbeddedTailnetStatus => ({
  enabled: desired.enabled,
  phase,
  controlUrl: desired.controlUrl,
  hostname: desired.hostname,
  tailscaleIps: [],
  tags: [],
  tagged: false,
  port: EMBEDDED_TAILNET_SERVICE_PORT,
  binaryAvailable,
  ...(desired.managedByEnv ? { managedByEnv: true } : {}),
  ...(error === undefined || error.trim() === "" ? {} : { error: boundedError(error) }),
});

const fromSidecarStatus = (desired: Desired, sidecar: SidecarStatus): EmbeddedTailnetStatus => {
  const hostname = nonEmpty(sidecar.hostname) ?? desired.hostname;
  const error = nonEmpty(sidecar.error);
  // A failed registration can leave the previous login URL in the sidecar's status.
  const loginUrl =
    sidecar.state === "needsLogin" && error !== undefined ? undefined : nonEmpty(sidecar.loginUrl);
  const magicDnsName = nonEmpty(sidecar.magicDnsName);
  const tailnetName = nonEmpty(sidecar.tailnetName);
  return {
    enabled: desired.enabled,
    phase: sidecar.state,
    controlUrl: desired.controlUrl,
    hostname,
    ...(loginUrl === undefined ? {} : { loginUrl }),
    ...(magicDnsName === undefined ? {} : { magicDnsName }),
    tailscaleIps: sidecar.tailscaleIps.flatMap((ip) => nonEmpty(ip) ?? []),
    tags: sidecar.tags.flatMap((tag) => nonEmpty(tag) ?? []),
    tagged: sidecar.tagged,
    ...(tailnetName === undefined ? {} : { tailnetName }),
    port: sidecar.port,
    binaryAvailable: true,
    ...(desired.managedByEnv ? { managedByEnv: true } : {}),
    ...(error === undefined ? {} : { error: boundedError(error) }),
  };
};

/** Mirrors `validateTargetURL` in `native/tailnet-node/proxy.go`. */
const isLoopbackTargetUrl = (targetUrl: string): boolean => {
  try {
    const parsed = new URL(targetUrl);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") &&
      parsed.port !== "" &&
      parsed.port !== "0" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
};

const sameStatus = (left: EmbeddedTailnetStatus, right: EmbeddedTailnetStatus) =>
  JSON.stringify(left) === JSON.stringify(right);

const sameStartCommand = (left: StartCommand | undefined, right: StartCommand) =>
  left !== undefined &&
  left.stateDir === right.stateDir &&
  left.controlUrl === right.controlUrl &&
  left.hostname === right.hostname &&
  left.targetUrl === right.targetUrl;

const restartDelayMs = (attempt: number) =>
  Math.min(INITIAL_RESTART_DELAY_MS * 2 ** attempt, MAX_RESTART_DELAY_MS);

export class EmbeddedTailnet extends Context.Service<
  EmbeddedTailnet,
  {
    /** Supervises the node in the caller's scope; `targetUrl` is this server's loopback origin. */
    readonly start: (targetUrl: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly getStatus: Effect.Effect<EmbeddedTailnetStatus>;
    /** The current status, then every change. */
    readonly subscribeStatus: Stream.Stream<EmbeddedTailnetStatus>;
    /** Saves the settings (never the auth key) and applies them. */
    readonly configure: (
      input: EmbeddedTailnetConfigureInput,
    ) => Effect.Effect<EmbeddedTailnetStatus, EmbeddedTailnetServiceError>;
    /** Forgets this node's identity on the current control server, then logs in afresh. */
    readonly reset: Effect.Effect<EmbeddedTailnetStatus, EmbeddedTailnetServiceError>;
  }
>()("t3/tailnet/EmbeddedTailnet") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const binary = yield* EmbeddedTailnetBinary.EmbeddedTailnetBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const osHostname = yield* HostProcess.Hostname;

  const stateDir = path.join(config.stateDir, "tailnet");
  const managedByEnv =
    config.embeddedTailnetEnabled !== undefined ||
    config.embeddedTailnetControlUrl !== undefined ||
    config.embeddedTailnetHostname !== undefined;

  const lock = yield* Semaphore.make(1);
  const changes = yield* PubSub.sliding<EmbeddedTailnetStatus>(16);
  const runtimeRef = yield* Ref.make<
    Option.Option<{ readonly scope: Scope.Scope; readonly targetUrl: string }>
  >(Option.none());
  const procRef = yield* Ref.make<Option.Option<SidecarProcess>>(Option.none());
  // The start command the current process last accepted, to skip repeating it.
  const appliedRef = yield* Ref.make<StartCommand | undefined>(undefined);
  const pendingAuthKey = yield* Ref.make<Option.Option<Redacted.Redacted<string>>>(Option.none());
  const restartAttempt = yield* Ref.make(0);
  const retryFiber = yield* Ref.make<Option.Option<Fiber.Fiber<unknown, unknown>>>(Option.none());
  let processSeq = 0;

  const derivedHostname = serverEnvironment.getDescriptor.pipe(
    Effect.map((descriptor) => descriptor.label),
    Effect.orElseSucceed(() => osHostname),
    Effect.map((label) => {
      const base = sanitizeEmbeddedTailnetHostname(label || osHostname);
      // Apart from the machine's own Tailscale node, which usually has its plain name.
      return base.startsWith("sunbringer")
        ? base
        : sanitizeEmbeddedTailnetHostname(`sunbringer-${base}`);
    }),
  );

  const readDesired = Effect.gen(function* () {
    const saved = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.embeddedTailnet),
      Effect.orElseSucceed(() => DEFAULT_EMBEDDED_TAILNET_SETTINGS),
    );
    const locked = policy.settings.lockedPaths;
    const enabled =
      ManagedLimits.lockedEmbeddedTailnetPath(locked, "enabled") !== undefined
        ? saved.enabled
        : (config.embeddedTailnetEnabled ?? saved.enabled);
    const rawControlUrl =
      ManagedLimits.lockedEmbeddedTailnetPath(locked, "controlUrl") !== undefined
        ? saved.controlUrl
        : (config.embeddedTailnetControlUrl ?? saved.controlUrl);
    const configuredHostname = (
      ManagedLimits.lockedEmbeddedTailnetPath(locked, "hostname") !== undefined
        ? saved.hostname
        : (config.embeddedTailnetHostname ?? saved.hostname)
    ).trim();
    const control = normalizeEmbeddedTailnetControlUrl(rawControlUrl);
    return {
      enabled,
      controlUrl: Result.match(control, {
        onSuccess: publicEmbeddedTailnetControlUrl,
        onFailure: () => rawControlUrl.trim(),
      }),
      control,
      hostname:
        configuredHostname === ""
          ? yield* derivedHostname
          : sanitizeEmbeddedTailnetHostname(configuredHostname),
      managedByEnv,
    } satisfies Desired;
  });

  const binaryAvailable = Effect.isSuccess(binary.resolve);
  const initialDesired = yield* readDesired;
  const initiallyAvailable = yield* binaryAvailable;
  const statusRef = yield* Ref.make(
    baseStatus(
      initialDesired,
      initiallyAvailable,
      !initialDesired.enabled ? "disabled" : initiallyAvailable ? "stopped" : "unavailable",
    ),
  );
  const desiredRef = yield* Ref.make(initialDesired);

  const publish = Effect.fnUntraced(function* (
    next: EmbeddedTailnetStatus,
    expected?: EmbeddedTailnetStatus,
  ) {
    const changed = yield* Ref.modify(statusRef, (previous) => {
      if (expected !== undefined && previous !== expected) return [false, previous];
      return [!sameStatus(previous, next), next];
    });
    if (!changed) return;
    if (next.phase === "running") yield* Ref.set(restartAttempt, 0);
    yield* PubSub.publish(changes, next);
  });

  const identityDir = (control: string) =>
    embeddedTailnetIdentityDir(stateDir, control).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
    );

  const closeProcess = Effect.gen(function* () {
    const current = yield* Ref.getAndSet(procRef, Option.none());
    yield* Ref.set(appliedRef, undefined);
    if (Option.isSome(current)) yield* Scope.close(current.value.scope, Exit.void);
  });

  const cancelRetry = Ref.getAndSet(retryFiber, Option.none()).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Fiber.interrupt })),
  );

  const scheduleRetry = Effect.fn("EmbeddedTailnet.scheduleRetry")(function* () {
    const runtime = yield* Ref.get(runtimeRef);
    if (Option.isNone(runtime)) return;
    const attempt = yield* Ref.getAndUpdate(restartAttempt, (value) => value + 1);
    yield* cancelRetry;
    const fiber = yield* Effect.sleep(Duration.millis(restartDelayMs(attempt))).pipe(
      Effect.andThen(Ref.set(retryFiber, Option.none())),
      Effect.andThen(reconcile()),
      Effect.ignore,
      Effect.forkIn(runtime.value.scope),
    );
    yield* Ref.set(retryFiber, Option.some(fiber));
  });

  const failNode = Effect.fn("EmbeddedTailnet.failNode")(function* (error: SidecarError) {
    yield* closeProcess;
    const desired = yield* Ref.get(desiredRef);
    yield* Effect.logWarning("Built-in Tailscale node failed", { error: error._tag });
    yield* publish(baseStatus(desired, true, "error", error.message));
    // A protocol version mismatch needs a reinstall; retrying in a loop cannot recover.
    if (error._tag === "SidecarHandshakeError" && error.receivedVersion !== undefined) {
      yield* cancelRetry;
      return;
    }
    yield* scheduleRetry();
  });

  const onProcessExit = Effect.fn("EmbeddedTailnet.onProcessExit")(function* (
    proc: SidecarProcess,
    error: SidecarError,
  ) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(procRef);
        // A replaced or deliberately stopped process exits quietly.
        if (Option.isNone(current) || current.value.id !== proc.id) return;
        const now = yield* Clock.currentTimeMillis;
        if (now - proc.startedAt >= STABLE_RUN_MS) yield* Ref.set(restartAttempt, 0);
        yield* failNode(error);
      }),
    );
  });

  const spawnProcess = Effect.fn("EmbeddedTailnet.spawnProcess")(function* (
    executablePath: string,
    runtimeScope: Scope.Scope,
  ) {
    const id = ++processSeq;
    const scope = yield* Scope.fork(runtimeScope);
    const spawned = yield* Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        spawner
          .spawn(
            ChildProcess.make(executablePath, [], {
              cwd: config.cwd,
              stdin: { stream: "pipe", endOnDone: false },
              stdout: "pipe",
              stderr: "pipe",
              // The node traps SIGTERM and shuts down cleanly, keeping its identity.
              killSignal: "SIGTERM",
              forceKillAfter: Duration.seconds(5),
            }),
          )
          .pipe(Effect.mapError((cause) => new SidecarSpawnError({ path: executablePath, cause }))),
        (child) => child.kill().pipe(Effect.ignore),
      );
      const hello = yield* Deferred.make<number>();
      const pending = new Map<string, Deferred.Deferred<SidecarStatus, SidecarError>>();
      let requestSeq = 0;
      let self: SidecarProcess | undefined;
      const writeMutex = yield* Semaphore.make(1);

      const handleEvent = (event: typeof SidecarEvent.Type) => {
        switch (event.type) {
          case "hello":
            return Deferred.succeed(hello, event.protocolVersion).pipe(Effect.asVoid);
          case "response": {
            const deferred = pending.get(event.id);
            if (deferred === undefined) return Effect.void;
            pending.delete(event.id);
            return (
              event.ok && event.status !== undefined
                ? Deferred.succeed(deferred, event.status)
                : Deferred.fail(
                    deferred,
                    new SidecarCommandError({
                      command: event.id.startsWith("stop") ? "stop" : "start",
                      reason: boundedError(event.error ?? "no reason given"),
                    }),
                  )
            ).pipe(Effect.asVoid);
          }
          case "status":
            return Effect.gen(function* () {
              const current = yield* Ref.get(procRef);
              if (Option.isNone(current) || current.value !== self) return;
              yield* publish(fromSidecarStatus(yield* Ref.get(desiredRef), event.status));
            });
        }
      };

      const reader = yield* handle.stdout.pipe(
        Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
        Stream.runForEach((value) =>
          decodeSidecarEvent(value).pipe(
            Effect.flatMap(handleEvent),
            // A newer sidecar may add events; one this build does not know is skipped.
            Effect.catchTags({ SchemaError: () => Effect.void }),
          ),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);

      const exited = Effect.raceFirst(
        handle.exitCode.pipe(
          Effect.map((code) => new SidecarExitedError({ exitCode: Number(code) })),
          Effect.orElseSucceed(() => new SidecarExitedError({})),
        ),
        Fiber.join(reader).pipe(Effect.as(new SidecarExitedError({}))),
      );

      const request: SidecarProcess["request"] = Effect.fn("EmbeddedTailnet.sidecarRequest")(
        function* (command: SidecarCommand, options) {
          const id = `${command.type}-${++requestSeq}`;
          const deferred = yield* Deferred.make<SidecarStatus, SidecarError>();
          pending.set(id, deferred);
          // The key travels only over stdin, never argv, logs, or errors; a failure drops it.
          const line = yield* encodeSidecarCommand({
            id,
            ...command,
            ...(options?.authKey === undefined ? {} : { authKey: Redacted.value(options.authKey) }),
            ...(options?.forceLogin === true ? { forceLogin: true } : {}),
          }).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line t3code/require-error-cause -- the encode error would echo the auth key
                new SidecarCommandError({ command: command.type, reason: "unencodable command" }),
            ),
          );
          const timeout = command.type === "start" ? START_TIMEOUT : COMMAND_TIMEOUT;
          return yield* writeMutex
            .withPermits(1)(Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), handle.stdin))
            .pipe(
              Effect.mapError((cause) => new SidecarExitedError({ cause })),
              Effect.andThen(Deferred.await(deferred)),
              Effect.timeoutOrElse({
                duration: timeout,
                orElse: () =>
                  Effect.fail(
                    new SidecarCommandTimeoutError({
                      command: command.type,
                      timeoutMs: Duration.toMillis(timeout),
                    }),
                  ),
              }),
              Effect.raceFirst(exited.pipe(Effect.flatMap(Effect.fail))),
              Effect.ensuring(Effect.sync(() => pending.delete(id))),
            );
        },
      );

      const version = yield* Effect.raceFirst(
        Deferred.await(hello),
        exited.pipe(Effect.flatMap(() => Effect.fail(new SidecarHandshakeError({})))),
      ).pipe(
        Effect.timeoutOrElse({
          duration: HANDSHAKE_TIMEOUT,
          orElse: () => Effect.fail(new SidecarHandshakeError({})),
        }),
      );
      if (version !== SIDECAR_PROTOCOL_VERSION) {
        return yield* new SidecarHandshakeError({ receivedVersion: version });
      }

      const proc: SidecarProcess = {
        id,
        scope,
        startedAt: yield* Clock.currentTimeMillis,
        request,
      };
      self = proc;
      yield* exited.pipe(
        Effect.flatMap((error) =>
          onProcessExit(proc, error).pipe(Effect.forkIn(runtimeScope), Effect.asVoid),
        ),
        Effect.forkScoped,
      );
      return proc;
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    return spawned;
  });

  type ReconcileOptions = {
    /** Stop the session first, so a new auth key or a fresh login takes effect. */
    readonly restart?: boolean;
    /** Delete the node's identity on the current control server before starting. */
    readonly reset?: boolean;
  };
  type ReconcileError = EmbeddedTailnetInvalidControlUrlError | EmbeddedTailnetResetError;

  const reconcileLocked = Effect.fn("EmbeddedTailnet.reconcile")(function* (
    options: ReconcileOptions,
  ) {
    const desired = yield* readDesired;
    yield* Ref.set(desiredRef, desired);
    if (options.reset) {
      if (Result.isFailure(desired.control)) {
        return yield* new EmbeddedTailnetInvalidControlUrlError({
          reason: desired.control.failure,
        });
      }
      // The node holds its state open; it has to be gone before the directory goes.
      yield* closeProcess;
      const dir = yield* identityDir(desired.control.success);
      yield* fileSystem
        .remove(dir, { recursive: true, force: true })
        .pipe(Effect.mapError((cause) => new EmbeddedTailnetResetError({ path: dir, cause })));
      yield* Effect.logInfo("Reset the built-in Tailscale node identity");
    }

    const resolved = yield* binary.resolve.pipe(Effect.result);
    const available = Result.isSuccess(resolved);
    if (!desired.enabled) {
      yield* cancelRetry;
      yield* closeProcess;
      return yield* publish(baseStatus(desired, available, "disabled"));
    }
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      yield* cancelRetry;
      yield* closeProcess;
      const refusal = ManagedLimits.refuseRemoteClients(
        policy,
        "so built-in Tailscale stays off",
      ).message;
      if ((yield* Ref.get(statusRef)).error !== boundedError(refusal)) {
        yield* Effect.logWarning("Built-in Tailscale is enabled but the managed policy refuses it");
      }
      return yield* publish(baseStatus(desired, available, "stopped", refusal));
    }
    if (Result.isFailure(desired.control)) {
      yield* closeProcess;
      return yield* publish(baseStatus(desired, available, "error", desired.control.failure));
    }
    if (Result.isFailure(resolved)) {
      yield* closeProcess;
      return yield* publish(baseStatus(desired, false, "unavailable", resolved.failure.message));
    }
    const runtime = yield* Ref.get(runtimeRef);
    // Not serving yet; `start` reconciles once there is a server to forward to.
    if (Option.isNone(runtime)) {
      return yield* publish(baseStatus(desired, true, "stopped"));
    }
    if (!isLoopbackTargetUrl(runtime.value.targetUrl)) {
      yield* cancelRetry;
      yield* closeProcess;
      return yield* publish(
        baseStatus(
          desired,
          true,
          "error",
          "Built-in Tailscale requires the server to listen on localhost (127.0.0.1, ::1, or all interfaces), not a specific non-loopback --host address.",
        ),
      );
    }

    const command: StartCommand = {
      type: "start",
      stateDir,
      controlUrl: desired.control.success,
      hostname: desired.hostname,
      targetUrl: runtime.value.targetUrl,
    };
    const transientKey = yield* Ref.get(pendingAuthKey);
    const restart = options.restart === true || Option.isSome(transientKey);
    const current = yield* Ref.get(procRef);
    if (
      !restart &&
      Option.isSome(current) &&
      sameStartCommand(yield* Ref.get(appliedRef), command)
    ) {
      return;
    }

    const outcome = yield* Effect.gen(function* () {
      const proc = Option.isSome(current)
        ? current.value
        : yield* spawnProcess(resolved.success, runtime.value.scope).pipe(
            Effect.tap((spawned) => Ref.set(procRef, Option.some(spawned))),
          );
      const previous = yield* Ref.get(statusRef);
      if (previous.phase !== "running" || restart) {
        yield* publish(baseStatus(desired, true, "starting"));
      }
      // The sidecar ignores a start that matches its session, auth key or not.
      if (restart && Option.isSome(current)) yield* proc.request({ type: "stop" });
      yield* Ref.set(pendingAuthKey, Option.none());
      const explicitAuthKey = Option.getOrUndefined(transientKey);
      const authKey = explicitAuthKey ?? config.embeddedTailnetAuthKey;
      // A watcher can publish a newer status on either side of the start response.
      // Sample after stop so its final event can't suppress the new session's snapshot.
      const beforeStart = yield* Ref.get(statusRef);
      const status = yield* proc.request(command, {
        authKey,
        // Force interactive re-enrollment only for an explicit one-time key so an untagged
        // node key can be replaced without forcing re-registration on ambient restarts.
        forceLogin: explicitAuthKey !== undefined,
      });
      yield* Ref.set(appliedRef, command);
      yield* cancelRetry;
      yield* publish(fromSidecarStatus(desired, status), beforeStart);
    }).pipe(Effect.result);
    if (Result.isFailure(outcome)) return yield* failNode(outcome.failure);
  });

  // The retry path above calls this; it runs only after `make` returns.
  const reconcile = (options: ReconcileOptions = {}): Effect.Effect<void, ReconcileError> =>
    lock.withPermits(1)(reconcileLocked(options));

  const start: EmbeddedTailnet["Service"]["start"] = Effect.fn("EmbeddedTailnet.start")(function* (
    targetUrl: string,
  ) {
    const scope = yield* Scope.Scope;
    if (Option.isSome(yield* Ref.get(runtimeRef))) return;
    yield* Ref.set(runtimeRef, Option.some({ scope, targetUrl }));
    yield* Scope.addFinalizer(
      scope,
      Ref.set(runtimeRef, Option.none()).pipe(
        Effect.andThen(Ref.set(procRef, Option.none())),
        Effect.andThen(Ref.set(appliedRef, undefined)),
      ),
    );
    // Edits from Settings, the CLI, or settings.json apply without a restart.
    const settingsChanges = yield* serverSettings.subscribeChanges;
    yield* settingsChanges.pipe(
      Stream.runForEach(() => reconcile().pipe(Effect.ignore({ log: true }))),
      Effect.forkScoped,
    );
    yield* reconcile().pipe(Effect.ignore({ log: true }), Effect.forkScoped);
  });

  const configure: EmbeddedTailnet["Service"]["configure"] = Effect.fn("EmbeddedTailnet.configure")(
    function* (input) {
      if (managedByEnv) return yield* new EmbeddedTailnetManagedByEnvironmentError();
      const saved = yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.embeddedTailnet),
        Effect.mapError((cause) => new EmbeddedTailnetSettingsError({ operation: "read", cause })),
      );
      const control = normalizeEmbeddedTailnetControlUrl(input.controlUrl ?? saved.controlUrl);
      if (Result.isFailure(control)) {
        return yield* new EmbeddedTailnetInvalidControlUrlError({ reason: control.failure });
      }
      if (input.enabled && !ManagedLimits.allowsRemoteClients(policy)) {
        return yield* ManagedLimits.refuseRemoteClients(
          policy,
          "so built-in Tailscale cannot be turned on",
        );
      }
      const authKey = nonEmpty(input.authKey);
      const patch: EmbeddedTailnetSettingsPatch = {
        enabled: input.enabled,
        ...(input.controlUrl === undefined
          ? {}
          : { controlUrl: publicEmbeddedTailnetControlUrl(control.success) }),
        ...(input.hostname === undefined ? {} : { hostname: input.hostname.trim() }),
      };
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const before = yield* Ref.get(statusRef);
          // Restart a failed registration to request a fresh login URL.
          const restart =
            authKey !== undefined ||
            (before.phase === "needsLogin" && before.loginUrl === undefined) ||
            before.phase === "error";
          yield* serverSettings.updateSettings({ embeddedTailnet: patch }).pipe(
            Effect.mapError(
              (cause) =>
                new EmbeddedTailnetSettingsError({
                  operation: "write",
                  ...(cause.operation === "write-managed-setting" ? { reason: cause.message } : {}),
                  cause,
                }),
            ),
          );
          yield* Ref.set(
            pendingAuthKey,
            input.enabled && authKey !== undefined
              ? Option.some(Redacted.make(authKey))
              : Option.none(),
          );
          yield* reconcileLocked({ restart }).pipe(
            Effect.ensuring(Ref.set(pendingAuthKey, Option.none())),
          );
          return yield* Ref.get(statusRef);
        }),
      );
    },
  );

  const reset: EmbeddedTailnet["Service"]["reset"] = lock
    .withPermits(1)(reconcileLocked({ reset: true }).pipe(Effect.andThen(Ref.get(statusRef))))
    .pipe(Effect.withSpan("EmbeddedTailnet.reset"));

  const getStatus = Ref.get(statusRef);

  return EmbeddedTailnet.of({
    start,
    getStatus,
    subscribeStatus: Stream.unwrap(
      subscribeBeforeSnapshotWithoutMutex(changes, getStatus).pipe(
        Effect.map(({ latest, changes }) => Stream.concat(Stream.make(latest), changes)),
      ),
    ),
    configure,
    reset,
  });
});

export const layer = Layer.effect(EmbeddedTailnet, make);

/** A node that is off and stays off, for tests that do not exercise it. */
export const layerTest = (overrides: Partial<EmbeddedTailnet["Service"]> = {}) => {
  const status: EmbeddedTailnetStatus = {
    enabled: false,
    phase: "disabled",
    controlUrl: "",
    tailscaleIps: [],
    tags: [],
    tagged: false,
    port: EMBEDDED_TAILNET_SERVICE_PORT,
    binaryAvailable: false,
  };
  return Layer.succeed(
    EmbeddedTailnet,
    EmbeddedTailnet.of({
      start: Effect.fn("EmbeddedTailnet.start")(() => Effect.void),
      getStatus: Effect.succeed(status),
      subscribeStatus: Stream.make(status),
      configure: Effect.fn("EmbeddedTailnet.configure")(() => Effect.succeed(status)),
      reset: Effect.succeed(status),
      ...overrides,
    }),
  );
};
