// `run_with_secrets` through its real access declaration, the real MessageSecrets over a real
// store, and a real shell; only the thread and project records are stand-ins.
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as MessageSecrets from "../../../secrets/MessageSecrets.ts";
import { fakeApiKey, layerMessageSecrets } from "../../../secrets/MessageSecrets.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as SecretsHandlers from "./handlers.ts";
import { SecretsToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:secrets");
const key = fakeApiKey();

interface Modes {
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

interface RunResult {
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
  readonly message?: string;
}

type RunServices =
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ProcessRunner.ProcessRunner
  | MessageSecrets.MessageSecrets
  | FileSystem.FileSystem
  | Path.Path;

/**
 * A live thread in `modes` whose user typed `key` into a message, and `run`, the tool as that
 * thread calls it, in a temp directory standing in for the project's checkout.
 */
const withTypedKey = <A, E>(
  modes: Modes,
  test: (context: {
    readonly name: string;
    readonly cwd: string;
    readonly run: (command: string) => Effect.Effect<RunResult, never, RunServices>;
  }) => Effect.Effect<A, E, RunServices>,
) => {
  const state = { cwd: "/unset" };
  const shell = McpToolAccessTestkit.liveThreadShell(threadId, modes);
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:secrets"),
    requestNamespace: "provider-session:secrets",
    thread: {
      threadId,
      providerSessionId: "provider-session:secrets",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
  const dependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(shell),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome({ workspaceRoot: state.cwd } as unknown as Project),
    }),
    ProcessRunner.layer,
  ).pipe(Layer.provideMerge(layerMessageSecrets({ protect: true })));

  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    state.cwd = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "sunbringer-run-with-secrets-" }),
    );
    const sent = yield* (yield* MessageSecrets.MessageSecrets).protect({
      text: `use ${key}`,
      title: undefined,
      scope: { projectId: shell.projectId },
    });
    const name = /\{\{(\w+)\}\}/.exec(sent.text)?.[1] ?? assert.fail("no placeholder");
    const toolkit = yield* SecretsToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(SecretsHandlers.layer)),
    );
    return yield* test({
      name,
      cwd: state.cwd,
      run: (command) =>
        toolkit.handle("run_with_secrets", { command }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result as RunResult),
          Effect.orDie,
        ),
    });
  }).pipe(Effect.provide(dependencies), Effect.scoped);
};

it.live("run_with_secrets gives the command the value and the model only the placeholder", () =>
  withTypedKey({}, ({ name, cwd, run }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const result = yield* run(
        [
          `printf '%s' "$${name}" > used.txt`,
          `echo "plain $${name}"`,
          `printf '%s' "$${name}" | base64`,
          `echo "bad $${name}" >&2`,
          "pwd",
        ].join("; "),
      );

      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "used.txt")), key);
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.stdout, `plain {{${name}}}\n{{${name}}}\n${cwd}\n`);
      assert.strictEqual(result.stderr, `bad {{${name}}}\n`);
      assert.notInclude(JSON.stringify(result), key);
    }),
  ),
);

it.live("run_with_secrets reports a failing command's exit code", () =>
  withTypedKey({}, ({ name, run }) =>
    Effect.gen(function* () {
      const result = yield* run(`test -n "$${name}" && exit 7`);

      assert.strictEqual(result.exitCode, 7);
    }),
  ),
);

it.live("run_with_secrets tells a model that wrote the placeholder to use the variable", () =>
  withTypedKey({}, ({ name, cwd, run }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;

      const result = yield* run(`echo {{${name}}} > used.txt`);

      assert.include(result.message, "`$NAME`, not as `{{NAME}}`");
      assert.deepEqual(yield* fileSystem.readDirectory(cwd), []);
    }),
  ),
);

it.live("run_with_secrets refuses a name no message stored and runs nothing", () =>
  withTypedKey({}, ({ cwd, run }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;

      const unknown = yield* run('echo "$API_KEY_aaaaaaaa" > used.txt');
      const none = yield* run("touch used.txt");

      assert.include(unknown.message, "No stored secret is named API_KEY_aaaaaaaa");
      assert.include(none.message, "reads no stored secret");
      assert.deepEqual(yield* fileSystem.readDirectory(cwd), []);
    }),
  ),
);

it.live.each<Modes>([
  { runtimeMode: "approval-required" },
  { runtimeMode: "auto-accept-edits" },
  { runtimeMode: "full-access", interactionMode: "plan" },
])("run_with_secrets from a $runtimeMode/$interactionMode thread runs nothing", (modes) =>
  withTypedKey(modes, ({ name, cwd, run }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;

      const result = yield* run(`echo "$${name}" > used.txt`);

      assert.include(result.message, "full-access/default calling thread");
      assert.deepEqual(yield* fileSystem.readDirectory(cwd), []);
    }),
  ),
);

it("maskOutput drops the tail of output cut short, where part of a value may sit", () => {
  const secrets = [{ name: "API_KEY_aaaaaaaa", value: "0123456789abcdef" }];

  const cut = SecretsHandlers.maskOutput(
    `${"x".repeat(40)} 0123456789abcdef 0123456789abc`,
    true,
    secrets,
  );

  assert.deepEqual(cut, { text: `${"x".repeat(40)} {{API_KEY_`, truncated: true });
  assert.deepEqual(SecretsHandlers.maskOutput("a 0123456789abcdef b", false, secrets), {
    text: "a {{API_KEY_aaaaaaaa}} b",
    truncated: false,
  });
});
