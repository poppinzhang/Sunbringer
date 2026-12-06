import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as NodeUtil from "node:util";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ProviderAuthController } from "./auth.ts";
import * as ProviderAuthFlow from "./providerAuthFlow.ts";

const MAX_ERROR_MESSAGE_LENGTH = 500;
const errorGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_LOGIN_OUTPUT_LINES = 5;

export const appendFailureDetail = (detail: string, reason: string): string => {
  let message = reason.trim();
  if (message.length > MAX_ERROR_MESSAGE_LENGTH) {
    let end = 0;
    for (const { index, segment } of errorGraphemes.segment(message)) {
      if (index + segment.length > MAX_ERROR_MESSAGE_LENGTH) break;
      end = index + segment.length;
    }
    message = `${message.slice(0, end).trimEnd()}…`;
  }
  if (message.length === 0) return detail;
  const trimmed = detail.trimEnd();
  const prefix = trimmed.endsWith(".") ? `${trimmed} ` : `${trimmed}. `;
  return `${prefix}${message}`;
};

const lastPrintedLines = (output: string): string => {
  const lines = NodeUtil.stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trimEnd())
    // A carriage return inside a line redraws it, so only the text after the last one is visible.
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trim())
    .filter((line) => line.length > 0)
    .slice(-MAX_LOGIN_OUTPUT_LINES)
    .join(" ");
  if (lines.length <= MAX_ERROR_MESSAGE_LENGTH) return lines;
  let tail = lines.slice(-(MAX_ERROR_MESSAGE_LENGTH - 1));
  const firstCodeUnit = tail.charCodeAt(0);
  if (firstCodeUnit >= 0xdc00 && firstCodeUnit <= 0xdfff) {
    tail = tail.slice(1);
  }
  return `…${tail.trimStart()}`;
};

/** Runs a provider's own login command in a PTY the client drives. Fails unless it exits with 0. */
export const runLoginTerminal = Effect.fnUntraced(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly pty: PtyAdapter.PtyAdapter["Service"];
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly context: ProviderAuthFlow.ProviderAuthFlowContext;
}) {
  const exited = yield* Deferred.make<number>();
  const output = yield* Queue.sliding<string>(64);
  const process = yield* input.pty
    .spawn({
      shell: input.command,
      args: [...input.args],
      cwd: input.cwd,
      cols: 80,
      rows: 24,
      env: input.env,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "start",
            detail: "Could not open the provider sign-in terminal.",
            cause,
          }),
      ),
    );
  // Kept in the callback so output that arrives just before exit is not lost to the reader.
  let printed = "";
  const detachData = process.onData((data) => {
    printed = (printed + data).slice(-4_096);
    Queue.offerUnsafe(output, data.slice(-16_384));
  });
  const detachExit = process.onExit(({ exitCode }) => {
    Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      detachData();
      detachExit();
      try {
        process.kill();
      } catch {}
    }),
  );
  let transcript = "";
  let outputOffset = 0;
  const update = () =>
    input.context.setInteraction(
      { type: "terminal", id: "terminal", output: transcript, outputOffset },
      (response) =>
        response.type === "terminal"
          ? Effect.try({
              try: () => {
                if (response.size) process.resize(response.size.cols, response.size.rows);
                if (response.data)
                  process.write(PtyAdapter.ptyInput(response.data, response.binary));
              },
              catch: () =>
                new ProviderSetupError({
                  instanceId: input.instanceId,
                  operation: "respond",
                  detail: "The provider sign-in terminal is no longer available.",
                }),
            })
          : Effect.void,
    );
  yield* update();
  yield* Queue.take(output).pipe(
    Effect.flatMap((data) => {
      outputOffset += data.length;
      transcript = (transcript + data).slice(-16_384);
      return update();
    }),
    Effect.forever,
    Effect.forkScoped,
  );
  if ((yield* Deferred.await(exited)) !== 0)
    return yield* new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "start",
      detail: appendFailureDetail(
        "The provider login command did not finish successfully.",
        lastPrintedLines(printed),
      ),
    });
});

export interface TerminalLoginMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** What follows the executable, such as `["auth", "login"]`. */
  readonly args: ReadonlyArray<string>;
}

export interface TerminalLogin {
  /** Absent without a PTY, because a login command needs a terminal. */
  readonly controller: ProviderAuthController | undefined;
  readonly stampSnapshot: (provider: ServerProvider) => ServerProvider;
}

/**
 * Sign-in for a provider whose only login is a CLI command. The server runs it by the path the
 * instance uses, so it works where the user's own shell cannot find the CLI.
 */
export const makeTerminalLoginAuth = Effect.fn("makeTerminalLoginAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly enabled: boolean;
  readonly executable: string;
  readonly methods: ReadonlyArray<TerminalLoginMethod>;
  /** Left out when the CLI has no sign-out command to rely on. */
  readonly logoutArgs?: ReadonlyArray<string>;
  /** False when signing out would not change the credentials this snapshot reports. */
  readonly canLogout?: (provider: ServerProvider) => boolean;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Checks the provider again, past any cache that holds the previous sign-in. */
  readonly refresh: Effect.Effect<ServerProvider>;
}) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  if (Option.isNone(pty)) {
    return {
      controller: undefined,
      stampSnapshot: (provider) => provider,
    } satisfies TerminalLogin;
  }
  const terminal = pty.value;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { logoutArgs } = options;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail, cause });

  const authenticate = Effect.fn("TerminalLoginAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.enabled) return yield* failure("start", "Enable this provider before signing in.");
    const method = options.methods.find((candidate) => candidate.id === methodId);
    if (!method) return yield* failure("start", "This sign-in method is no longer available.");
    yield* runLoginTerminal({
      instanceId: options.instanceId,
      pty: terminal,
      command: options.executable,
      args: method.args,
      cwd: options.cwd,
      env: options.environment,
      context,
    }).pipe(Effect.scoped);
    yield* context.verifying;
    const provider = yield* options.refresh;
    // A status that cannot tell stays "unknown"; the command's exit is then the only signal.
    if (provider.auth.status === "unauthenticated")
      return yield* failure(
        "start",
        provider.message ?? "The provider is still signed out. Try again.",
      );
  });

  const logout =
    logoutArgs === undefined
      ? Effect.fail(failure("logout", "Sign out with this provider's own command on the server."))
      : Effect.gen(function* () {
          const command = yield* resolveSpawnCommand(options.executable, logoutArgs, {
            env: options.environment,
          });
          const exitCode = yield* spawner
            .exitCode(
              ChildProcess.make(command.command, command.args, {
                shell: command.shell,
                cwd: options.cwd,
                env: options.environment,
                extendEnv: false,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
                forceKillAfter: "5 seconds",
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                failure("logout", "Could not run the provider's sign-out command.", cause),
              ),
            );
          if (Number(exitCode) !== 0)
            return yield* failure(
              "logout",
              "The provider's sign-out command did not finish successfully.",
            );
          yield* options.refresh;
        }).pipe(
          Effect.timeoutOrElse({
            duration: "60 seconds",
            orElse: () =>
              Effect.fail(failure("logout", "The provider did not finish signing out in time.")),
          }),
        );

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: options.credentialBinding,
    methods: Effect.succeed(
      options.methods.map((method): ProviderAuthMethod => ({
        id: method.id,
        name: method.name,
        description: method.description,
        type: "terminal",
      })),
    ),
    authenticate,
    logout,
  });

  return {
    // A peer on the same login changed it, so this instance's status is stale too.
    controller: {
      ...controller,
      invalidate: (controller.invalidate ?? Effect.void).pipe(
        Effect.andThen(options.refresh),
        Effect.asVoid,
      ),
    },
    stampSnapshot: (provider) =>
      provider.installed
        ? {
            ...provider,
            setup: { canInstall: false, ...provider.setup, canAuthenticate: true },
            auth: {
              ...provider.auth,
              canLogout: logoutArgs !== undefined && (options.canLogout?.(provider) ?? true),
            },
          }
        : provider,
  } satisfies TerminalLogin;
});
