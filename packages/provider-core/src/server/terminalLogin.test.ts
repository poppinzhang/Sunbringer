import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeTerminalLoginAuth } from "./terminalLogin.ts";

const instanceId = ProviderInstanceId.make("claude-work");
const executable = "/home/dev/.local/bin/claude";
const environment = { CLAUDE_CONFIG_DIR: "/home/dev/.claude-work" };

const provider = (auth: ServerProvider["auth"], message?: string): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.1.0",
  status: auth.status === "unauthenticated" ? "error" : "ready",
  auth,
  checkedAt: "2026-12-01T00:00:00.000Z",
  ...(message ? { message } : {}),
  models: [],
  skills: [],
  slashCommands: [],
});

const options = (refresh: Effect.Effect<ServerProvider>) => ({
  instanceId,
  credentialBinding: { owner: "provider" as const, key: "claude:home:/home/dev/.claude-work" },
  enabled: true,
  executable,
  methods: [
    { id: "claudeai", name: "Claude subscription", description: null, args: ["auth", "login"] },
    {
      id: "console",
      name: "Anthropic Console",
      description: null,
      args: ["auth", "login", "--console"],
    },
  ],
  logoutArgs: ["auth", "logout"],
  canLogout: (current: ServerProvider) => current.auth.type !== "apiKey",
  cwd: "/state",
  environment,
  refresh,
});

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const makeHarness = (
  input: { readonly status?: ServerProvider; readonly logoutExit?: number } = {},
) =>
  Effect.gen(function* () {
    let spawned: PtyAdapter.PtySpawnInput | undefined;
    let data: ((value: string) => void) | undefined;
    let exit: ((event: PtyAdapter.PtyExitEvent) => void) | undefined;
    let killed = false;
    let refreshes = 0;
    const written: Array<string | Buffer> = [];
    const commands: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const login = yield* makeTerminalLoginAuth(
      options(
        Effect.sync(() => {
          refreshes++;
          return input.status ?? provider({ status: "authenticated" });
        }),
      ),
    ).pipe(
      Effect.provideService(PtyAdapter.PtyAdapter, {
        spawn: (spawn) =>
          Effect.sync(() => {
            spawned = spawn;
            return {
              pid: 123,
              write: (value) => {
                written.push(value);
              },
              resize: () => {},
              kill: () => {
                killed = true;
              },
              onData: (callback) => {
                data = callback;
                return () => {
                  data = undefined;
                };
              },
              onExit: (callback) => {
                exit = callback;
                return () => {
                  exit = undefined;
                };
              },
            };
          }),
      }),
      Effect.provide(
        Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
          exitCode: (command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Expected a standard command.");
              commands.push({ command: command.command, args: command.args.map(String) });
              return ChildProcessSpawner.ExitCode(input.logoutExit ?? 0);
            }),
        }),
      ),
    );
    const { controller } = login;
    if (!controller) return yield* Effect.die("Expected a sign-in controller.");
    const state = (predicate: (state: ProviderAuthState) => boolean) =>
      controller
        .subscribe("owner")
        .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
    return {
      login,
      controller,
      state,
      phase: (phase: ProviderAuthState["phase"]) => state((value) => value.phase === phase),
      spawned: () => spawned,
      data: (value: string) => data?.(value),
      exit: (exitCode: number) => exit?.({ exitCode, signal: null }),
      killed: () => killed,
      refreshes: () => refreshes,
      written,
      commands,
    };
  });

it.effect("runs the login command the instance uses and checks its status afterwards", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const flow = yield* h.controller.start("owner", Effect.void, "console");
    yield* h.phase("waiting");
    assert.deepEqual(h.spawned(), {
      shell: executable,
      args: ["auth", "login", "--console"],
      cwd: "/state",
      cols: 80,
      rows: 24,
      env: environment,
    });
    h.data("Paste code here > ");
    yield* h.state(
      (value) =>
        value.interaction?.type === "terminal" && value.interaction.output === "Paste code here > ",
    );
    yield* h.controller.respond!("owner", {
      instanceId,
      flowId: flow.flowId!,
      interactionId: "terminal",
      response: { type: "terminal", data: "code\r" },
    });
    assert.deepEqual(h.written, ["code\r"]);
    h.exit(0);
    yield* h.phase("succeeded");
    assert.isTrue(h.killed());
    assert.strictEqual(h.refreshes(), 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("fails a sign-in that the next status check still reports signed out", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({
      status: provider({ status: "unauthenticated" }, "Claude Code is not authenticated."),
    });
    yield* h.controller.start("owner");
    yield* h.phase("waiting");
    assert.deepEqual(h.spawned()?.args, ["auth", "login"]);
    h.exit(0);
    const failed = yield* h.phase("failed");
    assert.strictEqual(failed.message, "Claude Code is not authenticated.");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reports what the login command printed when it fails", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.controller.start("owner");
    yield* h.phase("waiting");
    h.data("Login cancelled\r\n");
    h.exit(1);
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The provider login command did not finish successfully. Login cancelled",
    );
    assert.strictEqual(h.refreshes(), 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs out with the provider's command and checks status again", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const state = yield* h.controller.logout(Effect.void);
    assert.strictEqual(state.message, "Signed out.");
    assert.deepEqual(h.commands, [{ command: executable, args: ["auth", "logout"] }]);
    assert.strictEqual(h.refreshes(), 1);

    const failing = yield* makeHarness({ logoutExit: 1 });
    const result = yield* failing.controller.logout(Effect.void).pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(failing.refreshes(), 0);
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(layer),
  ),
);

it.effect("marks an installed provider as offering sign-in", () =>
  Effect.gen(function* () {
    const { login } = yield* makeHarness();
    const stamped = login.stampSnapshot(provider({ status: "authenticated", type: "max" }));
    assert.deepEqual(stamped.setup, { canInstall: false, canAuthenticate: true });
    assert.isTrue(stamped.auth.canLogout);
    assert.isFalse(
      login.stampSnapshot(provider({ status: "authenticated", type: "apiKey" })).auth.canLogout,
    );
    const missing = { ...provider({ status: "unknown" }), installed: false };
    assert.strictEqual(login.stampSnapshot(missing), missing);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("offers no sign-in where the server has no PTY", () =>
  Effect.gen(function* () {
    const login = yield* makeTerminalLoginAuth(
      options(Effect.succeed(provider({ status: "authenticated" }))),
    );
    assert.isUndefined(login.controller);
    const current = provider({ status: "unauthenticated" });
    assert.strictEqual(login.stampSnapshot(current), current);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
