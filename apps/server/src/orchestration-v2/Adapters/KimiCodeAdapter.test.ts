import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  ProviderReplayEntry,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ACP_PROTOCOL } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { KimiCodeDriver, KIMI_CODE_DRIVER_KIND } from "@t3tools/provider-kimi-code/server";
import { makeKimiCodeAdapter, makeKimiCodeProvider } from "@t3tools/provider-kimi-code/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectWorker from "../EffectWorker.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioStep,
} from "../../../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { makeAcpReplayCompletenessAssertion } from "./AcpAdapter.testkit.ts";

const instanceId = ProviderInstanceId.make("kimiCode");
const threadId = ThreadId.make("thread-kimi");
const sessionId = "kimi-conversation";
const resetAt = "2030-06-03T16:00:00.000Z";
const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(
  platform,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  TestProviderHost.layer({
    runBackgroundWork: false,
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
  }).pipe(Layer.provide(platform)),
);

const request = (method: string, params: unknown = "<any>"): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: { kind: "request", method, params },
});
const response = (method: string, result: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { kind: "response", method, result },
});
const availableModes = [
  { id: "default", name: "Default", description: "Manual approvals; tools execute normally." },
  { id: "plan", name: "Plan", description: "Read-only planning; no tool execution." },
  {
    id: "auto",
    name: "Auto",
    description:
      "Run unattended, including sensitive operations, while honoring explicit deny rules.",
  },
  {
    id: "yolo",
    name: "YOLO",
    description:
      "Approve routine operations automatically. Sensitive actions can still require confirmation.",
  },
];
const configs = (model = "one", thinking = "off", mode = "default") => [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: model,
    options: [
      { value: "one", name: "one" },
      { value: "two", name: "two" },
    ],
  },
  {
    type: "select",
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    currentValue: thinking,
    options: [
      { value: "off", name: "Thinking Off" },
      { value: "on", name: "Thinking On" },
    ],
  },
  {
    type: "select",
    id: "mode",
    name: "Mode",
    category: "mode",
    currentValue: mode,
    options: availableModes.map(({ id, name, description }) => ({ value: id, name, description })),
  },
];
const initialize = [
  request("initialize"),
  response("initialize", {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      sessionCapabilities: {
        list: {},
        resume: {},
        close: {},
        delete: {},
        fork: {},
        additionalDirectories: {},
      },
      mcpCapabilities: { http: true, sse: true },
      auth: { logout: {} },
    },
    authMethods: [
      {
        id: "login",
        type: "terminal",
        name: "Login with Kimi account",
        description: "Open the device-code login flow in a terminal.",
      },
    ],
    agentInfo: { name: "Kimi Code CLI", version: "2.9.0" },
  }),
];
const open = (configOptions = configs(), mode = "default") => [
  ...initialize,
  request("session/new", { cwd: "<workspace>", mcpServers: [] }),
  response("session/new", {
    sessionId,
    configOptions,
    modes: { currentModeId: mode, availableModes },
  }),
];
const close: ProviderReplayEntry[] = [
  request("session/close", { sessionId }),
  response("session/close", {}),
  { type: "runtime_exit", status: "success" },
];
const setConfig = (configId: string, value: string, configOptions: ReturnType<typeof configs>) => [
  request("session/set_config_option", { sessionId, configId, value }),
  response("session/set_config_option", { configOptions }),
];
const prompt = request("session/prompt");
const endTurn = response("session/prompt", { stopReason: "end_turn" });

const dispatch = (command: OrchestrationV2Command): OrchestratorV2ScenarioStep => ({
  type: "dispatch",
  command,
});
const send = (ordinal: number, model = "default", options?: ModelSelection["options"]) =>
  dispatch({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make("send-" + ordinal),
    messageId: MessageId.make("message-" + ordinal),
    createdBy: "user",
    creationSource: "web",
    text: "Inspect the workspace",
    attachments: [],
    modelSelection: { instanceId, model, ...(options ? { options } : {}) },
    dispatchMode: { type: "start_immediately" },
  });
const idle = { type: "await_thread_idle", threadId } as const;
const changeMode = (runtimeMode: RuntimeMode) =>
  dispatch({
    type: "thread.runtime-mode.set",
    threadId,
    runtimeMode,
    commandId: CommandId.make(runtimeMode),
  });

const replay = Effect.fn("KimiCodeTest.replay")(function* (
  name: string,
  entries: ProviderReplayEntry[],
  steps: OrchestratorV2ScenarioStep[],
  options?: {
    readonly usageRatios?: ReadonlyArray<number>;
    readonly customModels?: ReadonlyArray<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-replay-" });
  const transcript = {
    provider: KIMI_CODE_DRIVER_KIND,
    protocol: ACP_PROTOCOL,
    version: "1",
    scenario: name,
    entries,
  };
  const statusPath = path.join(home, "status.json");
  const transcriptPath = path.join(home, "transcript.json");
  yield* fs.writeFileString(transcriptPath, JSON.stringify(transcript));
  yield* fs.makeDirectory(path.join(home, "credentials"));
  yield* fs.writeFileString(
    path.join(home, "credentials", "kimi-code.json"),
    JSON.stringify({ access_token: "fixture" }),
  );
  yield* fs.writeFileString(path.join(home, "config.toml"), 'default_model = "one"');
  const script = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const cli = ChildProcessSpawner.make((cmd) => {
    if (!ChildProcess.isStandardCommand(cmd) || cmd.command !== node || cmd.args[0] !== "acp")
      return spawner.spawn(cmd);
    assert.deepEqual(cmd.args, ["acp"]);
    return spawner.spawn(
      ChildProcess.make(node, [script], {
        ...cmd.options,
        env: {
          ...cmd.options.env,
          SUNBRINGER_ACP_REPLAY_WORKSPACE: cmd.options.cwd,
          SUNBRINGER_ACP_REPLAY_TRANSCRIPT_PATH: transcriptPath,
          SUNBRINGER_ACP_REPLAY_STATUS_PATH: statusPath,
        },
      }),
    );
  });
  let usageReads = 0;
  const usageRatios = options?.usageRatios ?? [1];
  const postTurnUsage = yield* Deferred.make<void>();
  const http = HttpClient.make((req) =>
    Effect.gen(function* () {
      if (req.url.endsWith("/me"))
        return HttpClientResponse.fromWeb(req, Response.json({ user_id: "test" }));
      assert.isTrue(req.url.endsWith("/usages"));
      const index = usageReads++;
      if (usageReads === 2) yield* Deferred.succeed(postTurnUsage, undefined);
      const ratio = usageRatios[Math.min(index, usageRatios.length - 1)]!;
      return HttpClientResponse.fromWeb(
        req,
        Response.json({ usages: { limit_5h: { used_ratio: ratio, reset_time: resetAt } } }),
      );
    }),
  );
  const env = { KIMI_CODE_HOME: home, HOME: home, USERPROFILE: home };
  const customModels = options?.customModels ?? [];
  const provider = yield* makeKimiCodeProvider(
    {
      ...KimiCodeDriver.defaultConfig(),
      enabled: true,
      binaryPath: node,
      homePath: home,
      customModels,
    },
    env,
    (draft) => ({ ...draft, driver: KIMI_CODE_DRIVER_KIND, instanceId }),
    () => Effect.succeed({ provider: KIMI_CODE_DRIVER_KIND, packageName: null, update: null }),
    Effect.succeed(true),
  ).pipe(Effect.provideService(HttpClient.HttpClient, http));
  const adapter = yield* makeKimiCodeAdapter({
    instanceId,
    binaryPath: node,
    env,
    customModels,
    hooks: provider,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cli));
  let openedSession:
    | {
        readonly providerSession: {
          readonly capabilities: { readonly threads: { readonly canForkThread: boolean } };
        };
      }
    | undefined;
  const observedAdapter = {
    ...adapter,
    openSession: (...args: Parameters<typeof adapter.openSession>) =>
      adapter.openSession(...args).pipe(
        Effect.tap((session) =>
          Effect.sync(() => {
            openedSession = session;
          }),
        ),
      ),
  };
  const initial = yield* provider.snapshot.refresh;
  assert.equal(initial.usageLimits?.windows[0]?.resetsAt, resetAt);
  const scenario = {
    name,
    commands: [],
    steps: [
      dispatch({
        type: "thread.create",
        threadId,
        commandId: CommandId.make("create"),
        projectId: ProjectId.make("project-kimi"),
        modelSelection: { instanceId, model: "default" },
        createdBy: "user",
        creationSource: "web",
        title: name,
        branch: null,
        worktreePath: null,
        runtimeMode: "approval-required",
        interactionMode: "default",
      }),
      ...steps,
    ],
  };
  const result = yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    return yield* runOrchestratorV2Scenario(scenario, {
      afterSteps: worker.drain().pipe(Effect.orDie, Effect.asVoid),
    });
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        scenario,
        ProviderAdapterRegistry.layerSingle(observedAdapter),
      ),
    ),
  );
  yield* makeAcpReplayCompletenessAssertion(fs, statusPath, transcript);
  assert.isDefined(openedSession);
  assert.isFalse(openedSession.providerSession.capabilities.threads.canForkThread);
  const projection = result.projections.get(threadId);
  assert.isDefined(projection);
  return {
    projection,
    snapshot: provider.snapshot.getSnapshot,
    postTurnUsage: Deferred.await(postTurnUsage),
    usageReads: () => usageReads,
  };
});

describe("Kimi Code ACP orchestration", () => {
  it.effect(
    "discovers models and thinking, switches policy in session and restores the selected policy on resume",
    () =>
      Effect.gen(function* () {
        const thinkingOn = [{ id: "thinking", value: "on" }];
        const run = yield* replay(
          "model-and-mode",
          [
            ...open(configs("one", "off", "yolo"), "yolo"),
            ...setConfig("mode", "default", configs()),
            prompt,
            endTurn,
            ...setConfig("model", "two", configs("two")),
            ...setConfig("thinking", "on", configs("two", "on")),
            prompt,
            endTurn,
            ...setConfig("mode", "yolo", configs("two", "on", "yolo")),
            prompt,
            endTurn,
            ...setConfig("mode", "default", configs("two", "on", "default")),
            prompt,
            endTurn,
            ...close,
            ...initialize,
            request("session/resume", { sessionId, cwd: "<workspace>", mcpServers: [] }),
            response("session/resume", {
              configOptions: configs("two", "on", "default"),
              modes: { currentModeId: "default", availableModes },
            }),
            ...setConfig("model", "one", configs("one", "on", "default")),
            ...setConfig("mode", "auto", configs("one", "on", "auto")),
            prompt,
            endTurn,
            ...close,
          ],
          [
            send(1),
            idle,
            send(2, "two", thinkingOn),
            idle,
            changeMode("auto"),
            send(3, "two", thinkingOn),
            idle,
            changeMode("auto-accept-edits"),
            send(4, "two", thinkingOn),
            idle,
            {
              type: "advance_clock",
              duration: "31 minutes",
              awaitProviderSessionRelease: threadId,
            },
            changeMode("full-access"),
            send(5, "default", thinkingOn),
            idle,
          ],
          { customModels: ["custom-kimi"] },
        );
        assert.deepEqual(
          run.projection.runs.map((r) => r.status),
          Array(5).fill("completed"),
        );
        yield* run.postTurnUsage;
        const snapshot = yield* run.snapshot;
        assert.deepEqual(
          snapshot.models.map((model) => model.slug),
          ["one", "two", "custom-kimi"],
        );
        assert.deepEqual(
          snapshot.models[0]?.capabilities?.optionDescriptors?.map((d) => [
            d.id,
            d.role,
            d.currentValue,
          ]),
          [["thinking", "reasoning", "on"]],
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("persists permission decisions, form answers and todo updates", () =>
    Effect.gen(function* () {
      const decisions = [
        ["accept", "allow_once"],
        ["acceptForSession", "allow_always"],
        ["decline", "reject_once"],
      ] as const;
      const method = "session/request_permission";
      const choices = decisions.map(([, kind]) => ({ kind, name: kind, optionId: kind }));
      const permissions = decisions.flatMap(([, optionId], i): ProviderReplayEntry[] => [
        {
          type: "emit_inbound",
          frame: {
            kind: "request",
            method,
            params: {
              sessionId,
              toolCall: { toolCallId: "edit-" + i, title: "Edit file " + i, kind: "edit" },
              options: choices,
            },
          },
        },
        {
          type: "expect_outbound",
          frame: {
            kind: "response",
            method,
            result: { outcome: { outcome: "selected", optionId } },
          },
        },
      ]);
      const plan = (status: string): ProviderReplayEntry => ({
        type: "emit_inbound",
        frame: {
          kind: "notification",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "plan",
              entries: [{ content: "Inspect files", priority: "high", status }],
            },
          },
        },
      });
      const answers = { target: "tests" };
      const run = yield* replay(
        "permissions-questions-plan",
        [
          ...open(),
          prompt,
          plan("in_progress"),
          ...permissions,
          {
            type: "emit_inbound",
            frame: {
              kind: "request",
              method: "elicitation/create",
              params: {
                sessionId,
                mode: "form",
                message: "Which files?",
                requestedSchema: {
                  type: "object",
                  properties: { target: { type: "string", title: "Files" } },
                  required: ["target"],
                },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: {
              kind: "response",
              method: "elicitation/create",
              result: { action: "accept", content: answers },
            },
          },
          plan("completed"),
          endTurn,
          ...close,
        ],
        [
          send(1),
          ...decisions.map(([decision]) => ({
            type: "respond_to_next_runtime_request" as const,
            threadId,
            decision,
            commandId: CommandId.make(decision),
          })),
          {
            type: "respond_to_next_runtime_request",
            threadId,
            answers,
            commandId: CommandId.make("answer"),
          },
          idle,
        ],
      );
      assert.equal(run.projection.runs[0]?.status, "completed");
      assert.lengthOf(run.projection.runtimeRequests, 4);
      const todos = run.projection.plans.filter((p) => p.kind === "todo_list");
      assert.lengthOf(todos, 1);
      assert.equal(todos[0]?.steps[0]?.status, "completed");
      yield* run.postTurnUsage;
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect.each([
    {
      name: "ACP auth required",
      code: -32000,
      message: "Authentication required",
      expectedClass: "provider_error",
      expectedAuth: "unauthenticated",
      usageRatios: [0.4],
    },
    {
      name: "provider auth error",
      code: -32603,
      message: "Failed",
      data: { code: "provider.auth_error" },
      expectedClass: "provider_error",
      expectedAuth: "unauthenticated",
      usageRatios: [0.4],
    },
    {
      name: "provider rate limit",
      code: -32603,
      message: "Failed",
      data: { code: "provider.rate_limit" },
      expectedClass: "usage_limit",
      expectedAuth: "authenticated",
      usageRatios: [1],
    },
    {
      name: "provider api error after quota exhaustion refreshes usage before classifying",
      code: -32603,
      message: "Upstream request failed",
      data: { code: "provider.api_error" },
      expectedClass: "usage_limit",
      expectedAuth: "authenticated",
      usageRatios: [0.4, 1],
    },
    {
      name: "provider api error with remaining quota stays provider_error",
      code: -32603,
      message: "Upstream request failed",
      data: { code: "provider.api_error" },
      expectedClass: "provider_error",
      expectedAuth: "authenticated",
      usageRatios: [0.4, 0.4],
    },
  ])(
    "projects $name and updates the provider account state",
    ({ name, expectedClass, expectedAuth, usageRatios, ...error }) =>
      Effect.gen(function* () {
        const run = yield* replay(
          name,
          [
            ...open(),
            prompt,
            { type: "emit_inbound", frame: { kind: "response", method: "session/prompt", error } },
            ...close,
          ],
          [send(1), idle],
          { usageRatios },
        );
        assert.equal(run.projection.runs[0]?.status, "failed");
        const item = run.projection.turnItems.find((item) => item.type === "error");
        assert.isDefined(item);
        assert.equal(item.failure.class, expectedClass);
        const status = yield* run.snapshot;
        assert.equal(status.auth.status, expectedAuth);
        if (expectedClass === "usage_limit") assert.equal(item.failure.resetAt, resetAt);
        if (usageRatios.length > 1) assert.isAtLeast(run.usageReads(), 2);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
