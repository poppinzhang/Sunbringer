import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  type ChatAttachment,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { ACP_PROTOCOL } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2Event,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { DeepSeekHarnessSettings } from "@t3tools/provider-deepseek-harness/settings";
import {
  DEEPSEEK_HARNESS_DRIVER_KIND,
  DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
  DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE,
  DeepSeekHarnessProviderCapabilitiesV2,
  makeDeepSeekHarnessAdapterV2,
} from "@t3tools/provider-deepseek-harness/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapterV2.testkit.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const isProviderSetupError = Schema.is(ProviderSetupError);
const SESSION_ID = "a1640bb8-fc73-4fa1-bff5-e2ab1c6e7042";
const ENABLED_SETTINGS = Schema.decodeSync(DeepSeekHarnessSettings)({ enabled: true });

type Frame = Record<string, unknown>;
const outbound = (method: string, params: unknown = "<any>"): Frame => ({
  type: "expect_outbound",
  label: method,
  frame: { kind: "request", method, params },
});
const answer = (method: string, result: unknown): Frame => ({
  type: "emit_inbound",
  label: `${method}.result`,
  frame: { kind: "response", method, result },
});
const answerError = (
  method: string,
  error: { readonly code: number; readonly message: string; readonly data?: unknown },
): Frame => ({
  type: "emit_inbound",
  label: `${method}.error`,
  frame: { kind: "response", method, error },
});
const sessionUpdate = (update: Record<string, unknown>, sessionId = SESSION_ID): Frame => ({
  type: "emit_inbound",
  label: `update.${String(update.sessionUpdate)}`,
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId, update },
  },
});

// Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.

const RECORDED_INITIALIZE = {
  protocolVersion: 1,
  agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
  agentCapabilities: {
    mcpCapabilities: { http: true },
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    sessionCapabilities: { close: {}, list: {}, resume: {} },
  },
  authMethods: [],
};

const RECORDED_REASONING_OPTION = (currentValue = "high") => ({
  id: "reasoning_effort",
  name: "Reasoning effort",
  category: "thought_level",
  type: "select",
  currentValue,
  options: [
    { value: "off", name: "Off", description: "Use for simple tasks that do not need reasoning." },
    { value: "low", name: "Low", description: "Prefer for routine or latency-sensitive tasks." },
    { value: "high", name: "High", description: "The default balance for most tasks." },
    { value: "max", name: "Max", description: "Reserve for the hardest quality-first tasks." },
  ],
});

const RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS = (reasoning = "high") => [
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
        ],
      },
    ],
  },
  RECORDED_REASONING_OPTION(reasoning),
];

const RECORDED_FAILING_T3_MCP_ERROR = {
  code: -32603,
  message: "Internal error",
  data: { details: "mcp-client(t3-code): initial connection or tool synchronization failed" },
};

const RECORDED_FAILING_USER_MCP_ERROR = {
  code: -32603,
  message: "Internal error",
  data: {
    details:
      "mcp-client(My_Cool_Server_2a537525): initial connection or tool synchronization failed",
  },
};

const RECORDED_UNAUTHENTICATED_PROMPT_ERROR = {
  code: -32603,
  message:
    'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment',
};

const initializeFrames: ReadonlyArray<Frame> = [
  outbound("initialize"),
  answer("initialize", RECORDED_INITIALIZE),
];

const closeSessionFrames = (sessionId = SESSION_ID): ReadonlyArray<Frame> => [
  outbound("session/close", { sessionId }),
  answer("session/close", {}),
];

// Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/model-control.ts` + `dsh-llm-deepseek-account`).

const SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS = (
  currentValue = '["deepseek-official","deepseek-v4-flash"]',
  reasoning = "high",
) => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: [
      ...(currentValue === '["deepseek-official","deepseek-v4-flash"]'
        ? [
            {
              group: "deepseek-official",
              name: "DeepSeek",
              options: [
                {
                  value: '["deepseek-official","deepseek-v4-flash"]',
                  name: "deepseek-v4-flash",
                },
              ],
            },
          ]
        : []),
      {
        group: "deepseek-account",
        name: "DeepSeek Account",
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
    ],
  },
  RECORDED_REASONING_OPTION(reasoning),
];

const runDeepSeekHarnessScenario = Effect.fn("runDeepSeekHarnessScenario")(function* (input: {
  readonly scenario: string;
  readonly frames: ReadonlyArray<Frame>;
  readonly runtimeMode: RuntimeMode;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly resumeSessionId?: string;
  readonly mcpContext?: {
    readonly endpoint: string;
    readonly authorizationHeader: string;
    readonly userServers?: ReadonlyArray<{
      readonly name: string;
      readonly url: string;
    }>;
  };
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly runTurn?: boolean;
  readonly approveRequests?: boolean;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: `t3-dsh-${input.scenario}-`,
  });
  const statusPath = path.join(replayDir, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: DEEPSEEK_HARNESS_DRIVER_KIND,
      protocol: ACP_PROTOCOL,
      version: "1",
      scenario: input.scenario,
      entries: input.frames as never,
    },
    DEEPSEEK_HARNESS_DRIVER_KIND,
  );
  const instanceId = ProviderInstanceId.make(`dsh-${input.scenario}`);
  const threadId = ThreadId.make(`thread-dsh-${input.scenario}`);
  const providerSessionId = ProviderSessionId.make(`provider-session-dsh-${input.scenario}`);
  if (input.mcpContext) {
    yield* mcpSessions.set({
      environmentId: EnvironmentId.make("env-test"),
      threadId,
      providerSessionId,
      providerInstanceId: instanceId,
      endpoint: input.mcpContext.endpoint,
      authorizationHeader: input.mcpContext.authorizationHeader,
      browserToolsAvailable: false,
      ...(input.mcpContext.userServers === undefined
        ? {}
        : {
            tools: {
              servers: input.mcpContext.userServers.map((server) => ({
                name: server.name,
                enabled: true,
                transport: {
                  type: "http" as const,
                  url: server.url,
                  headers: [],
                },
              })),
              disabledSkills: [],
              fingerprint: "test-tools",
            },
          }),
    });
  }

  let authRequiredCount = 0;
  let turnCompletedCount = 0;
  const completedProviders: Array<string | undefined> = [];
  const observedConfigs: Array<ReadonlyArray<unknown>> = [];
  const sentPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];

  const replayMakeRuntime = makeAcpReplayRuntime({
    transcript,
    statusPath,
    scriptPath: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
    childProcessSpawner,
    fileSystem,
  });

  const adapter = yield* makeDeepSeekHarnessAdapterV2({
    instanceId,
    settings: ENABLED_SETTINGS,
    environment: {},
    selfInvocation: yield* resolveSelfInvocation(),
    onSessionStarted: (configOptions) =>
      Effect.sync(() => {
        if (configOptions) observedConfigs.push(configOptions);
      }),
    onConfigOptionsUpdated: (configOptions) =>
      Effect.sync(() => {
        observedConfigs.push(configOptions);
      }),
    onTurnCompleted: (provider) =>
      Effect.sync(() => {
        turnCompletedCount += 1;
        completedProviders.push(provider);
      }),
    onAuthRequired: Effect.sync(() => {
      authRequiredCount += 1;
    }),
    makeRuntime: (runtimeInput) =>
      replayMakeRuntime(runtimeInput).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          prompt: (payload, promptOptions) => {
            sentPrompts.push(payload.prompt);
            return runtime.prompt(payload, promptOptions);
          },
        })),
      ),
  });

  const modelSelection = {
    instanceId,
    model: input.model ?? "default",
    ...(input.reasoningEffort === undefined
      ? {}
      : { options: [{ id: "reasoning_effort", value: input.reasoningEffort }] }),
  };
  const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode,
    interactionMode: "default",
    cwd: replayDir,
  });

  const collectedEvents: Array<ProviderAdapterV2Event> = [];
  const capabilities = yield* Effect.gen(function* () {
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy,
      ...(input.resumeSessionId === undefined
        ? {}
        : { initialNativeThreadId: input.resumeSessionId }),
    });
    if (input.runTurn !== true) {
      return session.providerSession.capabilities;
    }

    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    const now = yield* DateTime.now;
    const pendingApproval =
      yield* Deferred.make<
        Extract<
          ProviderAdapterV2Event,
          { readonly type: "runtime_request.updated" }
        >["runtimeRequest"]["id"]
      >();
    const collector = yield* session.events.pipe(
      Stream.tap((event) =>
        Effect.gen(function* () {
          collectedEvents.push(event);
          if (
            input.approveRequests === true &&
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending"
          ) {
            yield* Deferred.succeed(pendingApproval, event.runtimeRequest.id);
          }
        }),
      ),
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runDrain,
      Effect.forkChild,
    );

    yield* session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make(`project:${threadId}`),
        title: "DeepSeek Harness adapter test",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: runtimePolicy.runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run:${threadId}:1`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt:${threadId}:1`),
      rootNodeId: NodeId.make(`node:${threadId}:1`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message:${threadId}:1`),
        text: "Inspect the workspace",
        attachments: input.attachments ?? [],
      },
      modelSelection,
      runtimePolicy,
    });
    if (input.approveRequests === true) {
      const requestId = yield* Deferred.await(pendingApproval);
      yield* session.respondToRuntimeRequest({ requestId, decision: "accept" });
    }
    yield* Fiber.join(collector);
    return session.providerSession.capabilities;
  }).pipe(Effect.scoped);

  yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
  return {
    capabilities,
    events: collectedEvents,
    authRequiredCount,
    turnCompletedCount,
    completedProviders,
    observedConfigs,
    sentPrompts,
  };
});

describe("DeepSeekHarnessAdapterV2", () => {
  it("declares honest capabilities for dsh --profile acp", () => {
    assert.isTrue(DeepSeekHarnessProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
    assert.isFalse(
      DeepSeekHarnessProviderCapabilitiesV2.sessions.supportsRuntimeModeSwitchInSession,
    );
    assert.isFalse(
      DeepSeekHarnessProviderCapabilitiesV2.sessions.supportsRuntimeModeSwitchOnResume,
    );
    assert.isFalse(DeepSeekHarnessProviderCapabilitiesV2.threads.canForkThread);
    assert.isFalse(DeepSeekHarnessProviderCapabilitiesV2.threads.canForkFromTurn);
    assert.isTrue(DeepSeekHarnessProviderCapabilitiesV2.tools.supportsMcpTools);
    assert.isFalse(DeepSeekHarnessProviderCapabilitiesV2.planning.emitsPlanUpdated);
    assert.isFalse(DeepSeekHarnessProviderCapabilitiesV2.planning.supportsStructuredQuestions);
    assert.isFalse(DeepSeekHarnessProviderCapabilitiesV2.subagents.supportsSubagents);
    assert.deepEqual(DeepSeekHarnessProviderCapabilitiesV2.runtimePolicy, {
      enforcement: "native",
    });
  });

  // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
  it.effect("retries session/new without Sunbringer MCP when dsh fails to connect to t3-code", () =>
    Effect.gen(function* () {
      const result = yield* runDeepSeekHarnessScenario({
        scenario: "mcp-fallback-recorded",
        runtimeMode: "approval-required",
        mcpContext: {
          endpoint: "http://127.0.0.1:1/mcp",
          authorizationHeader: "Bearer test-token",
        },
        frames: [
          ...initializeFrames,
          outbound("session/new", {
            cwd: "<workspace>",
            mcpServers: [
              {
                type: "http",
                name: "t3-code",
                url: "http://127.0.0.1:1/mcp",
                headers: [{ name: "Authorization", value: "Bearer test-token" }],
              },
            ],
          }),
          answerError("session/new", RECORDED_FAILING_T3_MCP_ERROR),
          outbound("session/new", {
            cwd: "<workspace>",
            mcpServers: [],
          }),
          answer("session/new", {
            sessionId: SESSION_ID,
            configOptions: RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS(),
          }),
          ...closeSessionFrames(),
        ],
      });
      assert.isAtLeast(result.observedConfigs.length, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
  it.effect(
    "keeps user MCP servers on t3-code fallback and surfaces failing user MCP server by name",
    () =>
      Effect.gen(function* () {
        const exit = yield* runDeepSeekHarnessScenario({
          scenario: "user-mcp-failure-recorded",
          runtimeMode: "approval-required",
          mcpContext: {
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer test-token",
            userServers: [{ name: "My Cool Server", url: "http://127.0.0.1:2/mcp" }],
          },
          frames: [
            ...initializeFrames,
            outbound("session/new", {
              cwd: "<workspace>",
              mcpServers: [
                {
                  type: "http",
                  name: "t3-code",
                  url: "http://127.0.0.1:1/mcp",
                  headers: [{ name: "Authorization", value: "Bearer test-token" }],
                },
                {
                  type: "http",
                  name: "My Cool Server",
                  url: "http://127.0.0.1:2/mcp",
                  headers: [],
                },
              ],
            }),
            answerError("session/new", RECORDED_FAILING_T3_MCP_ERROR),
            outbound("session/new", {
              cwd: "<workspace>",
              mcpServers: [
                {
                  type: "http",
                  name: "My Cool Server",
                  url: "http://127.0.0.1:2/mcp",
                  headers: [],
                },
              ],
            }),
            answerError("session/new", RECORDED_FAILING_USER_MCP_ERROR),
          ],
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error)[0];
          const setupCause =
            failure && typeof failure === "object" && "cause" in failure
              ? (failure.cause as { readonly cause?: unknown })?.cause
              : undefined;
          assert.isTrue(isProviderSetupError(setupCause));
          if (isProviderSetupError(setupCause)) {
            assert.include(setupCause.message, 'MCP server "My Cool Server"');
          }
        }
      }).pipe(Effect.provide(testLayer)),
  );

  // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials.
  it.effect("translates recorded unauthenticated prompt failure and triggers onAuthRequired", () =>
    Effect.gen(function* () {
      const result = yield* runDeepSeekHarnessScenario({
        scenario: "unauthenticated-recorded",
        runtimeMode: "approval-required",
        reasoningEffort: "low",
        runTurn: true,
        frames: [
          ...initializeFrames,
          outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
          answer("session/new", {
            sessionId: SESSION_ID,
            configOptions: RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS("high"),
          }),
          outbound("session/set_config_option", {
            sessionId: SESSION_ID,
            configId: "reasoning_effort",
            value: "low",
          }),
          answer("session/set_config_option", {
            configOptions: RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS("low"),
          }),
          outbound("session/prompt"),
          answerError("session/prompt", RECORDED_UNAUTHENTICATED_PROMPT_ERROR),
          ...closeSessionFrames(),
        ],
      });
      assert.equal(result.authRequiredCount, 1);
      assert.equal(result.turnCompletedCount, 0);
      const terminal = result.events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type, "turn.terminal");
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.message, DEEPSEEK_HARNESS_SIGN_IN_MESSAGE);
      }
    }).pipe(Effect.provide(testLayer)),
  );

  // Recorded from real `dsh@0.2.2-rc.5 --profile acp` without credentials (`session/resume` + MCP fallback).
  it.effect(
    "resumes an existing session and falls back cleanly if t3-code MCP fails on resume",
    () =>
      Effect.gen(function* () {
        const result = yield* runDeepSeekHarnessScenario({
          scenario: "resume-mcp-fallback-recorded",
          runtimeMode: "full-access",
          resumeSessionId: SESSION_ID,
          mcpContext: {
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer test-token",
          },
          frames: [
            ...initializeFrames,
            outbound("session/resume", {
              sessionId: SESSION_ID,
              cwd: "<workspace>",
              mcpServers: [
                {
                  type: "http",
                  name: "t3-code",
                  url: "http://127.0.0.1:1/mcp",
                  headers: [{ name: "Authorization", value: "Bearer test-token" }],
                },
              ],
            }),
            answerError("session/resume", RECORDED_FAILING_T3_MCP_ERROR),
            outbound("session/resume", {
              sessionId: SESSION_ID,
              cwd: "<workspace>",
              mcpServers: [],
            }),
            answer("session/resume", {
              configOptions: RECORDED_UNAUTHENTICATED_CONFIG_OPTIONS("low"),
            }),
            ...closeSessionFrames(),
          ],
        });
        assert.isAtLeast(result.observedConfigs.length, 1);
      }).pipe(Effect.provide(testLayer)),
  );

  // Recorded `initialize` (`promptCapabilities.image: false`) from real `dsh@0.2.2-rc.5` without
  // credentials, plus source-derived `session/prompt` completion.
  it.effect(
    "sends saved image attachment path as text when dsh reports promptCapabilities.image false, and sends inline images when advertised true",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const host = yield* ProviderHost.ProviderHost;
        const screenshot = {
          type: "image",
          id: "screenshot-dsh-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 8,
        } as const;
        const screenshotPath = host.resolveAttachmentPath(screenshot);
        if (screenshotPath === null) return assert.fail("expected a screenshot path");
        yield* fileSystem.writeFile(
          screenshotPath,
          Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
        );

        const withoutImages = yield* runDeepSeekHarnessScenario({
          scenario: "image-fallback-path-only",
          runtimeMode: "approval-required",
          runTurn: true,
          attachments: [screenshot],
          frames: [
            ...initializeFrames,
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            sessionUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Read the screenshot via path." },
            }),
            answer("session/prompt", { stopReason: "end_turn" }),
            ...closeSessionFrames(),
          ],
        });
        const blocksWithoutImages = withoutImages.sentPrompts[0] ?? [];
        assert.deepEqual(
          blocksWithoutImages.filter((block) => block.type !== "text"),
          [],
        );
        assert.include(
          blocksWithoutImages
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n"),
          `[Attached image "screenshot.png" is saved at: ${screenshotPath}]`,
        );

        // Derived from ACP spec: if a future `dsh` advertises `promptCapabilities.image: true`,
        // inline image blocks are sent automatically without adapter overrides.
        const withImages = yield* runDeepSeekHarnessScenario({
          scenario: "image-inline-when-advertised",
          runtimeMode: "approval-required",
          runTurn: true,
          attachments: [screenshot],
          frames: [
            outbound("initialize"),
            answer("initialize", {
              ...RECORDED_INITIALIZE,
              agentCapabilities: {
                ...RECORDED_INITIALIZE.agentCapabilities,
                promptCapabilities: { image: true, audio: false, embeddedContext: false },
              },
            }),
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            sessionUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Saw the inline image." },
            }),
            answer("session/prompt", { stopReason: "end_turn" }),
            ...closeSessionFrames(),
          ],
        });
        const blocksWithImages = withImages.sentPrompts[0] ?? [];
        assert.isTrue(blocksWithImages.some((block) => block.type === "image"));
      }).pipe(Effect.provide(testLayer)),
  );

  // Derived from `dsh@0.2.2-rc.5` source (`dsh-acp/src/{model-control,updates,index}.ts` + `dsh-tool-*`).
  it.effect(
    "routes Default to deepseek-account, normalizes dsh tool calls, enforces one-shot escalation approvals, and reports usage (derived from dsh source)",
    () =>
      Effect.gen(function* () {
        const result = yield* runDeepSeekHarnessScenario({
          scenario: "source-derived-turn-tools-approval",
          runtimeMode: "approval-required",
          model: "default",
          runTurn: true,
          approveRequests: true,
          frames: [
            ...initializeFrames,
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(),
            }),
            // Default switches away from stale/unauthenticated deepseek-official to deepseek-account.
            outbound("session/set_config_option", {
              sessionId: SESSION_ID,
              configId: "model",
              value: '["deepseek-account","deepseek-flash"]',
            }),
            answer("session/set_config_option", {
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            sessionUpdate({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Checking README and writing notes.txt." },
            }),
            sessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "call-read",
              title: "read",
              kind: "other",
              status: "in_progress",
              rawInput: { file_path: "README.md" },
            }),
            sessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "call-read",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "# Project" } }],
            }),
            sessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "call-edit",
              title: "edit",
              kind: "other",
              status: "in_progress",
              rawInput: { file_path: "README.md", old_string: "# Project", new_string: "# Demo" },
            }),
            sessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "call-edit",
              status: "completed",
            }),
            sessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "call-grep",
              title: "grep",
              kind: "other",
              status: "in_progress",
              rawInput: { pattern: "Demo", path: "README.md" },
            }),
            sessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "call-grep",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "README.md:1:# Demo" } }],
            }),
            sessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "call-web",
              title: "web_search",
              kind: "other",
              status: "in_progress",
              rawInput: { queries: ["deepseek harness acp"] },
            }),
            sessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "call-web",
              status: "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: "See https://github.com/deepseek-ai/deepseek-harness",
                  },
                },
              ],
            }),
            // Derived from `dsh-tool-bash/src/index.ts`: under `read-only`, a mutating command
            // asks via `session/request_permission` when escalating with `sandbox_permissions`.
            sessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "call-bash",
              title: "bash",
              kind: "other",
              status: "in_progress",
              rawInput: {
                command: "touch notes.txt",
                sandbox_permissions: "workspace-write",
                justification: "Create notes.txt inside the workspace",
              },
            }),
            {
              type: "emit_inbound",
              label: "session/request_permission",
              frame: {
                kind: "request",
                method: "session/request_permission",
                params: {
                  sessionId: SESSION_ID,
                  toolCall: { toolCallId: "call-bash" },
                  options: [
                    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
                    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
                  ],
                },
              },
            },
            {
              type: "expect_outbound",
              label: "session/request_permission.result",
              frame: {
                kind: "response",
                method: "session/request_permission",
                result: { outcome: { outcome: "selected", optionId: "allow-once" } },
              },
            },
            sessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "call-bash",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "[exit code: 0]" } }],
            }),
            sessionUpdate({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "All checks completed." },
            }),
            sessionUpdate({
              sessionUpdate: "usage_update",
              used: 12_345,
              size: 1_048_576,
            }),
            answer("session/prompt", { stopReason: "end_turn" }),
            ...closeSessionFrames(),
          ],
        });

        assert.equal(result.turnCompletedCount, 1);
        assert.deepEqual(result.completedProviders, ["deepseek-account"]);
        assert.equal(result.authRequiredCount, 0);

        const approvalItem = result.events.find(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.equal(approvalItem?.type, "turn_item.updated");
        if (
          approvalItem?.type === "turn_item.updated" &&
          approvalItem.turnItem.type === "approval_request"
        ) {
          assert.deepEqual(
            approvalItem.turnItem.options?.map((option) => option.decision),
            ["accept", "decline", "cancel"],
          );
        }

        const turnItems = result.events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const itemTypes = new Set(turnItems.map((item) => item.type));
        assert.isTrue(itemTypes.has("reasoning"));
        assert.isTrue(
          turnItems.some(
            (item) =>
              item.type === "dynamic_tool" &&
              item.toolName === "Read" &&
              item.title?.includes("README.md") === true,
          ),
        );
        assert.isTrue(itemTypes.has("file_change"));
        assert.isTrue(itemTypes.has("file_search"));
        assert.isTrue(itemTypes.has("web_search"));
        assert.isTrue(itemTypes.has("command_execution"));
        assert.isTrue(
          result.events.some(
            (event) => event.type === "message.updated" && event.message.role === "assistant",
          ),
        );

        const usageEvent = result.events.find(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage !== null &&
            event.providerThread.contextUsage !== undefined,
        );
        assert.equal(usageEvent?.type, "provider_thread.updated");
        if (usageEvent?.type === "provider_thread.updated") {
          assert.equal(usageEvent.providerThread.contextUsage?.usedTokens, 12_345);
          assert.equal(usageEvent.providerThread.contextUsage?.maxTokens, 1_048_576);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  // Produced by real `dsh@0.2.2-rc.5` against the local mock endpoint (HTTP 401/402/429).
  it.effect(
    "classifies mock-produced HTTP 401, 402, and 429 prompt errors and triggers onAuthRequired on mid-turn 401",
    () =>
      Effect.gen(function* () {
        const auth401 = yield* runDeepSeekHarnessScenario({
          scenario: "mock-401-invalid-key",
          runtimeMode: "full-access",
          runTurn: true,
          frames: [
            ...initializeFrames,
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            answerError("session/prompt", {
              code: -32603,
              message:
                "Internal error: turn failed: Authentication Fails, Your api key: ****-key is invalid",
            }),
            ...closeSessionFrames(),
          ],
        });
        assert.equal(auth401.authRequiredCount, 1);
        assert.equal(auth401.turnCompletedCount, 0);
        const authTerminal = auth401.events.find((event) => event.type === "turn.terminal");
        assert.equal(authTerminal?.type, "turn.terminal");
        if (authTerminal?.type === "turn.terminal") {
          assert.equal(authTerminal.status, "failed");
          assert.equal(authTerminal.failure?.class, "provider_error");
          assert.equal(authTerminal.failure?.message, DEEPSEEK_HARNESS_SIGN_IN_MESSAGE);
        }

        const quota402 = yield* runDeepSeekHarnessScenario({
          scenario: "mock-402-insufficient-balance",
          runtimeMode: "full-access",
          runTurn: true,
          frames: [
            ...initializeFrames,
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            answerError("session/prompt", {
              code: -32603,
              message: "Internal error: turn failed: Insufficient Balance",
            }),
            ...closeSessionFrames(),
          ],
        });
        assert.equal(quota402.authRequiredCount, 0);
        const quotaTerminal = quota402.events.find((event) => event.type === "turn.terminal");
        assert.equal(quotaTerminal?.type, "turn.terminal");
        if (quotaTerminal?.type === "turn.terminal") {
          assert.equal(quotaTerminal.status, "failed");
          assert.equal(quotaTerminal.failure?.class, "usage_limit");
          assert.equal(quotaTerminal.failure?.message, DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE);
        }

        const rate429 = yield* runDeepSeekHarnessScenario({
          scenario: "mock-429-rate-limit",
          runtimeMode: "full-access",
          runTurn: true,
          frames: [
            ...initializeFrames,
            outbound("session/new", { cwd: "<workspace>", mcpServers: [] }),
            answer("session/new", {
              sessionId: SESSION_ID,
              configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                '["deepseek-account","deepseek-flash"]',
              ),
            }),
            outbound("session/prompt"),
            answerError("session/prompt", {
              code: -32603,
              message: "Internal error: turn failed: Rate Limit Reached",
            }),
            ...closeSessionFrames(),
          ],
        });
        assert.equal(rate429.authRequiredCount, 0);
        const rateTerminal = rate429.events.find((event) => event.type === "turn.terminal");
        assert.equal(rateTerminal?.type, "turn.terminal");
        if (rateTerminal?.type === "turn.terminal") {
          assert.equal(rateTerminal.status, "failed");
          assert.equal(rateTerminal.failure?.class, "usage_limit");
          assert.equal(rateTerminal.failure?.message, DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  // Derived from `dsh@0.2.2-rc.5` source (`dsh-permission-presets/src/index.ts`): because `dsh`
  // pins sandbox/approval into each session log at creation, changing runtime mode on an existing
  // thread must open a fresh `dsh` session (never `session/resume` the old one) with portable handoff.
  it.live(
    "starts a fresh dsh session with portable handoff on runtime mode change instead of resuming the pinned native session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const replayScriptPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        );
        const replayDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-dsh-mode-change-",
        });

        const SESSION_FULL_ACCESS = "11111111-1111-4111-8111-111111111111";
        const SESSION_SUPERVISED = "22222222-2222-4222-8222-222222222222";
        const SESSION_WORKSPACE_WRITE = "33333333-3333-4333-8333-333333333333";

        const processSpecs: ReadonlyArray<{
          readonly name: string;
          readonly frames: ReadonlyArray<Frame>;
        }> = [
          {
            name: "process-1-full-access",
            frames: [
              ...initializeFrames,
              outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
              answer("session/new", {
                sessionId: SESSION_FULL_ACCESS,
                configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                  '["deepseek-account","deepseek-flash"]',
                ),
              }),
              outbound("session/prompt"),
              sessionUpdate(
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Remembered code word BLUE-42." },
                },
                SESSION_FULL_ACCESS,
              ),
              answer("session/prompt", { stopReason: "end_turn" }),
              ...closeSessionFrames(SESSION_FULL_ACCESS),
            ],
          },
          {
            // Must issue `session/new` (never `session/resume`) after mode change to approval-required,
            // and handle both Turn 2 (with handoff) and Turn 3 (same mode, reused live session).
            name: "process-2-supervised",
            frames: [
              ...initializeFrames,
              outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
              answer("session/new", {
                sessionId: SESSION_SUPERVISED,
                configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                  '["deepseek-account","deepseek-flash"]',
                ),
              }),
              outbound("session/prompt"),
              sessionUpdate(
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "The code word is BLUE-42." },
                },
                SESSION_SUPERVISED,
              ),
              answer("session/prompt", { stopReason: "end_turn" }),
              outbound("session/prompt"),
              sessionUpdate(
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Still supervised on the same session." },
                },
                SESSION_SUPERVISED,
              ),
              answer("session/prompt", { stopReason: "end_turn" }),
              ...closeSessionFrames(SESSION_SUPERVISED),
            ],
          },
          {
            // Mode change to auto-accept-edits also starts a fresh session rather than resuming.
            name: "process-3-auto-accept-edits",
            frames: [
              ...initializeFrames,
              outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
              answer("session/new", {
                sessionId: SESSION_WORKSPACE_WRITE,
                configOptions: SOURCE_DERIVED_ACCOUNT_CONFIG_OPTIONS(
                  '["deepseek-account","deepseek-flash"]',
                ),
              }),
              outbound("session/prompt"),
              sessionUpdate(
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Now in workspace-write mode." },
                },
                SESSION_WORKSPACE_WRITE,
              ),
              answer("session/prompt", { stopReason: "end_turn" }),
              ...closeSessionFrames(SESSION_WORKSPACE_WRITE),
            ],
          },
        ];

        const preparedProcesses = yield* Effect.forEach(processSpecs, (spec) =>
          Effect.gen(function* () {
            const statusPath = path.join(replayDir, `${spec.name}.status.json`);
            const transcript = yield* decodeAcpReplayTranscript(
              {
                provider: DEEPSEEK_HARNESS_DRIVER_KIND,
                protocol: ACP_PROTOCOL,
                version: "1",
                scenario: spec.name,
                entries: spec.frames as never,
              },
              DEEPSEEK_HARNESS_DRIVER_KIND,
            );
            return {
              statusPath,
              transcript,
              makeRuntime: makeAcpReplayRuntime({
                transcript,
                statusPath,
                scriptPath: replayScriptPath,
                childProcessSpawner,
                fileSystem,
              }),
            };
          }),
        );

        const instanceId = ProviderInstanceId.make("deepseekHarness");
        const projectId = ProjectId.make("project:dsh-mode-change");
        const threadId = ThreadId.make("thread:dsh-mode-change");
        const modelSelection = { instanceId, model: "default" } as const;
        const openedRuntimes: Array<{
          readonly runtimeMode: RuntimeMode;
          readonly resumeSessionId: string | undefined;
        }> = [];
        const sentPromptTexts: Array<string> = [];
        let nextProcessIndex = 0;

        const registryLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
          Effect.gen(function* () {
            const adapter = yield* makeDeepSeekHarnessAdapterV2({
              instanceId,
              settings: ENABLED_SETTINGS,
              environment: {},
              selfInvocation,
              makeRuntime: (runtimeInput) => {
                const entry = preparedProcesses[nextProcessIndex++];
                if (entry === undefined) {
                  return Effect.die(new Error(`Unexpected extra dsh launch #${nextProcessIndex}`));
                }
                openedRuntimes.push({
                  runtimeMode: runtimeInput.runtimePolicy.runtimeMode,
                  resumeSessionId: runtimeInput.resumeSessionId,
                });
                return entry.makeRuntime(runtimeInput).pipe(
                  Effect.map((runtime) => ({
                    ...runtime,
                    prompt: (payload, promptOptions) => {
                      sentPromptTexts.push(
                        payload.prompt
                          .flatMap((block) => (block.type === "text" ? [block.text] : []))
                          .join("\n"),
                      );
                      return runtime.prompt(payload, promptOptions);
                    },
                  })),
                );
              },
            });
            return [adapter];
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              IdAllocator.layer,
              TestProviderHost.layer().pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          ),
        );

        const scenario = {
          name: "deepseek-harness-runtime-mode-change",
          commands: [],
          steps: [
            {
              type: "dispatch" as const,
              command: {
                type: "thread.create" as const,
                commandId: CommandId.make("cmd:dsh:thread"),
                threadId,
                projectId,
                createdBy: "user" as const,
                creationSource: "web" as const,
                title: "Mode Change Thread",
                modelSelection,
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
                branch: null,
                worktreePath: null,
              },
            },
            {
              type: "dispatch" as const,
              command: {
                type: "message.dispatch" as const,
                commandId: CommandId.make("cmd:dsh:turn-1"),
                threadId,
                messageId: MessageId.make("msg:dsh:1"),
                createdBy: "user" as const,
                creationSource: "web" as const,
                text: "Remember code word BLUE-42.",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" as const },
              },
            },
            { type: "await_thread_idle" as const, threadId },
            {
              type: "dispatch" as const,
              command: {
                type: "thread.runtime-mode.set" as const,
                commandId: CommandId.make("cmd:dsh:mode-supervised"),
                threadId,
                runtimeMode: "approval-required" as const,
              },
            },
            {
              type: "dispatch" as const,
              command: {
                type: "message.dispatch" as const,
                commandId: CommandId.make("cmd:dsh:turn-2"),
                threadId,
                messageId: MessageId.make("msg:dsh:2"),
                createdBy: "user" as const,
                creationSource: "web" as const,
                text: "What was the code word?",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" as const },
              },
            },
            { type: "await_thread_idle" as const, threadId },
            {
              type: "dispatch" as const,
              command: {
                type: "message.dispatch" as const,
                commandId: CommandId.make("cmd:dsh:turn-3"),
                threadId,
                messageId: MessageId.make("msg:dsh:3"),
                createdBy: "user" as const,
                creationSource: "web" as const,
                text: "Stay in supervised mode.",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" as const },
              },
            },
            { type: "await_thread_idle" as const, threadId },
            {
              type: "dispatch" as const,
              command: {
                type: "thread.runtime-mode.set" as const,
                commandId: CommandId.make("cmd:dsh:mode-auto-accept-edits"),
                threadId,
                runtimeMode: "auto-accept-edits" as const,
              },
            },
            {
              type: "dispatch" as const,
              command: {
                type: "message.dispatch" as const,
                commandId: CommandId.make("cmd:dsh:turn-4"),
                threadId,
                messageId: MessageId.make("msg:dsh:4"),
                createdBy: "user" as const,
                creationSource: "web" as const,
                text: "Now edit inside the workspace.",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" as const },
              },
            },
            { type: "await_thread_idle" as const, threadId },
          ],
        };

        const result = yield* runOrchestratorV2Scenario(scenario).pipe(
          Effect.provide(ProviderReplayHarness.layerWithRegistry(scenario, registryLayer)),
        );

        const projection = result.projections.get(threadId);
        assert.isDefined(projection);
        assert.equal(projection?.runs.length, 4);
        assert.deepEqual(
          projection?.runs.map((run) => [run.ordinal, run.status]),
          [
            [1, "completed"],
            [2, "completed"],
            [3, "completed"],
            [4, "completed"],
          ],
        );

        // Three fresh dsh launches; none passed resumeSessionId from a different runtime mode.
        assert.deepEqual(openedRuntimes, [
          { runtimeMode: "full-access", resumeSessionId: undefined },
          { runtimeMode: "approval-required", resumeSessionId: undefined },
          { runtimeMode: "auto-accept-edits", resumeSessionId: undefined },
        ]);

        for (const prepared of preparedProcesses) {
          yield* makeAcpReplayCompletenessAssertion(
            fileSystem,
            prepared.statusPath,
            prepared.transcript,
          );
        }
        assert.equal(
          projection?.providerThreads[0]?.nativeThreadRef?.nativeId,
          SESSION_WORKSPACE_WRITE,
        );

        // Two portable full-thread summary handoffs: one for full-access -> approval-required,
        // one for approval-required -> auto-accept-edits (none for same-mode Turn 3).
        const summaryHandoffs = (projection?.contextHandoffs ?? []).filter(
          (handoff) => handoff.strategy === "full_thread_summary",
        );
        assert.equal(summaryHandoffs.length, 2);

        // Turn 2 carried Turn 1's conversation context into the fresh supervised dsh session.
        assert.equal(sentPromptTexts.length, 4);
        assert.include(sentPromptTexts[1] ?? "", "BLUE-42");
        assert.include(sentPromptTexts[1] ?? "", "What was the code word?");
        // Turn 3 reused the supervised session without duplicating a recovery handoff.
        assert.notInclude(sentPromptTexts[2] ?? "", "BLUE-42");
        // Turn 4 carried the conversation into the fresh auto-accept-edits session.
        assert.include(sentPromptTexts[3] ?? "", "BLUE-42");
      }).pipe(Effect.provide(testLayer)),
  );
});
