import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  GLM_ZCODE_DRIVER_KIND,
  GlmZcodeDriver,
  makeGlmZcodeAdapter,
  makeGlmZcodeCredentials,
  makeGlmZcodeProvider,
  makeZCodeAppServerConnection,
} from "@t3tools/provider-glm-zcode/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("glm-subscription");
const threadId = ThreadId.make("glm-thread");
const messageId = MessageId.make("glm-prompt");
const sessionId = "zcode-session";
const turnId = "zcode-turn";
const providerId = "account:bigmodel-individual-coding-plan";
const modelId = "fixture-model";
const model = { providerId, modelId, options: { reasoningLevel: "high" } };
const modelSelection = { instanceId, model: modelId };
const resetAt = "2035-06-01T12:00:00.000Z";

const platform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(
  platform,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  McpProviderSessions.layer,
  TestProviderHost.layer({ runBackgroundWork: false }).pipe(Layer.provide(platform)),
);

const decodeFrame = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Union([Schema.Int, Schema.String]),
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      result: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.Unknown),
    }),
  ),
);

const makeReplay = Effect.fn("GlmZcodeTest.makeReplay")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const binaryPath = path.join(home, "zcode.cjs");
  yield* fs.writeFileString(binaryPath, "");
  yield* fs.makeDirectory(path.join(home, "provider"));
  yield* fs.writeFileString(path.join(home, "provider", "zcode-builtin.json"), '{"revision":1}');
  yield* (yield* makeGlmZcodeCredentials(instanceId)).save({
    mode: "oauth",
    family: "bigmodel",
    user: { userId: "alice" },
    accountIdentity: "alice",
    rawFamilyToken: "fixture-management",
    zcodeJwtToken: "fixture-product",
    sessionRevision: "fixture-revision",
    generation: 1,
    location: { orgId: "org", projectId: "project", apiKeyId: "fixture-key" },
  });
  const responses = new Map<string, unknown>([
    [
      "access_tokens",
      {
        code: 200,
        data: { accessToken: "fixture-pat", tokenType: "Bearer", expiresIn: 600, expiresAt: 600 },
      },
    ],
    [
      "limit",
      {
        data: {
          limits: [
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 100,
              nextResetTime: Date.parse(resetAt),
            },
          ],
        },
      },
    ],
    [
      "status",
      {
        code: 0,
        data: {
          available_five_hour_resets: [],
          available_week_resets: [],
          latest_five_hour_reset_history: null,
          latest_week_reset_history: null,
          has_unread_history: false,
        },
      },
    ],
  ]);
  const http = HttpClient.make((req) =>
    Effect.sync(() => {
      const body = responses.get(req.url.split("/").at(-1) ?? "");
      assert.isDefined(body, `Unexpected subscription request to ${req.url}`);
      return HttpClientResponse.fromWeb(req, Response.json(body));
    }),
  );
  const provider = yield* makeGlmZcodeProvider({
    instanceId,
    settings: { ...GlmZcodeDriver.defaultConfig(), enabled: true, binaryPath },
    environment: [],
    stamp: (draft) => ({ ...draft, driver: GLM_ZCODE_DRIVER_KIND, instanceId }),
    resolveMaintenance: () =>
      Effect.succeed({ provider: GLM_ZCODE_DRIVER_KIND, packageName: null, update: null }),
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
  expect((yield* provider.snapshot.refresh).auth).toMatchObject({
    status: "authenticated",
    type: "oauth",
  });

  const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const outbound = yield* Queue.unbounded<ReturnType<typeof decodeFrame>>();
  const exited = yield* Deferred.make<number>();
  const end = Effect.all([Queue.end(inbound), Deferred.succeed(exited, 0)]).pipe(Effect.asVoid);
  const push = (frame: unknown) =>
    Queue.offer(inbound, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
  const adapter = yield* makeGlmZcodeAdapter({
    instanceId,
    hooks: provider,
    connectionFactory: (_spawn, handlers) =>
      makeZCodeAppServerConnection(
        {
          stdin: Sink.forEach((bytes: Uint8Array) => {
            const frame = decodeFrame(new TextDecoder().decode(bytes));
            return frame.method === "session/close"
              ? push({ id: frame.id, result: { closed: true } })
              : Queue.offer(outbound, frame);
          }).pipe(Sink.mapEffect(() => end)),
          stdout: Stream.fromQueue(inbound),
          stderr: Stream.empty,
          exitCode: Deferred.await(exited),
          terminate: end,
        },
        handlers,
      ),
  });

  const exchange = Effect.fn("GlmZcodeTest.exchange")(function* (
    method: string,
    params: Record<string, unknown>,
    result: unknown,
  ) {
    const frame = yield* Queue.take(outbound);
    expect(frame).toMatchObject({ method, params });
    yield* push({ id: frame.id, result });
  });
  let seq = 0;
  const event = (type: string, payload: unknown) =>
    push({
      method: "session/event",
      params: {
        sessionId,
        turnId,
        seq: ++seq,
        eventId: "event-" + seq,
        timestamp: seq,
        type,
        payload,
      },
    });
  return { provider, adapter, exchange, event, push, reply: Queue.take(outbound) };
});

const startTurn = Effect.fn("GlmZcodeTest.startTurn")(function* (
  wire: Effect.Success<ReturnType<typeof makeReplay>>,
  worktreePath: string,
  plan: boolean,
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.realPath(worktreePath);
  const workspace = { workspacePath: cwd, workspaceKey: cwd };
  const mode = "build";
  yield* orch.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("glm-project"),
    modelSelection,
    createdBy: "user",
    creationSource: "web",
    title: "GLM ZCode",
    branch: null,
    worktreePath,
    runtimeMode: "approval-required",
    interactionMode: plan ? "plan" : "default",
  });
  yield* orch.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send"),
    threadId,
    messageId,
    createdBy: "user",
    creationSource: "web",
    text: "Review the file.",
    attachments: [],
    modelSelection,
    dispatchMode: { type: "start_immediately" },
  });
  yield* wire.exchange(
    "provider/updateAccountConfig",
    {
      revision: "fixture-revision",
      providers: { [providerId]: { access: { type: "zhipu-account", entitled: true } } },
    },
    { receivedRevision: "fixture-revision", providerCount: 2, status: "received" },
  );
  const row = (id: string) => ({
    ref: { providerId, modelId: id },
    label: id,
    properties: {
      inputFormat: {
        supportsText: true,
        supportsImage: false,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
    },
  });
  const snapshot = {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId,
      workspace,
      sessionKind: "interactive",
      title: "Fixture",
      mode,
      status: "idle",
      createdAt: 1,
      updatedAt: 1,
      model,
    },
    settings: {
      model: { current: model, available: [row(modelId), row("fixture-alternate")] },
      mode: { current: mode },
      thoughtLevel: { enabled: true, current: "high", available: [] },
    },
    projection: {
      sessionId,
      mode,
      status: "idle",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 10000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages: [],
  };
  yield* wire.exchange("session/create", { workspace, mode, model }, snapshot);
  yield* wire.exchange(
    "session/subscribe",
    { sessionId, includeSnapshot: true },
    { sessionId, eventSeq: 0, events: [] },
  );
  if (plan) {
    yield* wire.exchange("session/setMode", { sessionId, mode: "plan" }, snapshot);
  }
  yield* wire.exchange("session/setMode", { sessionId, mode: "build" }, snapshot);
  if (plan) {
    yield* wire.exchange("session/setMode", { sessionId, mode: "plan" }, snapshot);
  }
  yield* wire.exchange(
    "session/send",
    { sessionId, inputId: messageId, modelSelection: model },
    { sessionId, accepted: true, stateRevision: 1 },
  );

  const watch = (when: (event: OrchestrationV2DomainEvent) => boolean) =>
    orch.streamStoredEvents.pipe(
      Stream.filter(({ event }) => event.threadId === threadId && when(event)),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  const projection = orch.getThreadProjection(threadId);
  const finish = Effect.fn("GlmZcodeTest.finish")(function* (failure?: {
    providerErrorCode: string;
  }) {
    const ended = yield* watch(
      (e) =>
        e.type === "run.updated" &&
        (e.payload.status === "completed" || e.payload.status === "failed"),
    );
    if (failure) {
      yield* wire.event("turn.failed", {
        inputId: messageId,
        turnPhase: "processing_input",
        error: {
          type: "ModelError",
          message: "Coding Plan allowance exhausted",
          code: "model_request_failed",
          attribution: { ...failure, statusCode: 429 },
        },
      });
    } else {
      yield* wire.event("turn.completed", {
        inputId: messageId,
        response: "",
        resultType: "success",
        tokenCount: 21,
        toolCallCount: 1,
        duration: 20,
        usage: { inputTokens: 12, outputTokens: 9 },
      });
    }
    yield* Fiber.join(ended);
    yield* worker.drain();
    const settled = yield* projection;
    expect(settled.runs).toMatchObject([{ status: failure ? "failed" : "completed" }]);
    return settled;
  });

  const interaction = Effect.fn("GlmZcodeTest.interaction")(function* (
    method: string,
    params: Record<string, unknown>,
  ) {
    const waiting = yield* watch(
      (e) => e.type === "turn-item.updated" && e.payload.status === "waiting",
    );
    yield* wire.push({
      id: "reverse-id",
      method,
      params: { sessionId, turnId, requestId: "native-request", ...params },
    });
    yield* Fiber.join(waiting);
    const pending = yield* projection;
    const request = pending.runtimeRequests.find((r) => r.status === "pending");
    assert.isDefined(request);
    const respond = Effect.fn("GlmZcodeTest.respond")(function* (
      decision: ProviderApprovalDecision,
      answers?: ProviderUserInputAnswers,
    ) {
      yield* orch.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId: request.id,
        decision,
        ...(answers && { answers }),
      });
      return yield* wire.reply;
    });
    return { request, pending, respond };
  });

  yield* wire.event("turn.started", {
    inputId: messageId,
    input: "Review the file.",
    turnNumber: 0,
  });
  return { ...wire, orch, workspace, finish, interaction, fs, projection };
});

function scenario<A, E, R>(
  name: string,
  verify: (turn: Effect.Success<ReturnType<typeof startTurn>>) => Effect.Effect<A, E, R>,
  plan = false,
) {
  return Effect.gen(function* () {
    const wire = yield* makeReplay();
    const worktree = yield* checkpointWorkspace(name);
    return yield* startTurn(wire, worktree, plan).pipe(
      Effect.flatMap(verify),
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name },
          ProviderAdapterRegistry.layerSingle(wire.adapter),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(services));
}

describe("GLM ZCode through the orchestrator", () => {
  it.effect(
    "uses the subscription and live catalog, then projects streamed reasoning, text and a file diff",
    () =>
      scenario(
        "glm-stream",
        Effect.fnUntraced(function* (t) {
          expect((yield* t.provider.snapshot.getSnapshot).models.map((m) => m.slug)).toEqual([
            modelId,
            "fixture-alternate",
          ]);
          yield* t.push({
            id: "headers",
            method: "interaction/requestProviderRuntimeHeaders",
            params: {
              sessionId,
              turnId,
              requestId: "lookup",
              workspace: t.workspace,
              providerId,
              modelSelection: model,
              reason: "model-request",
            },
          });
          expect(yield* t.reply).toMatchObject({
            id: "headers",
            result: {
              headersApplied: true,
              requestAuth: { apiKey: "fixture-pat", apiKeyId: "fixture-key" },
            },
          });
          yield* t.event("model.streaming", {
            kind: "reasoning_delta",
            assistantMessageId: "answer",
            partId: "thought",
            delta: "Checking the patch.",
          });
          for (const delta of ["Looks ", "good."]) {
            yield* t.event("model.streaming", {
              kind: "text_delta",
              assistantMessageId: "answer",
              delta,
            });
          }
          yield* t.event("model.streaming", {
            kind: "tool_call",
            toolCallId: "edit",
            input: { file_path: "a.ts" },
          });
          yield* t.event("tool.updated", {
            kind: "scheduled",
            toolName: "Edit",
            toolCallId: "edit",
            inputOmitted: true,
            inputRef: "model_stream",
          });
          yield* t.event("tool.updated", {
            kind: "result",
            toolCallId: "edit",
            duration: 3,
            result: {
              success: true,
              display: {
                kind: "file_diff",
                filePath: "a.ts",
                additions: 1,
                deletions: 1,
                structuredPatch: [
                  { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] },
                ],
              },
            },
          });
          const projection = yield* t.finish();
          expect(projection.providerTurns).toMatchObject([
            {
              status: "completed",
              nativeTurnRef: { nativeId: turnId },
              tokenUsage: { usedTokens: 21 },
            },
          ]);
          expect(projection.messages.filter((m) => m.role === "assistant")).toMatchObject([
            { text: "Looks good.", streaming: false },
          ]);
          expect(projection.turnItems).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "reasoning",
                text: "Checking the patch.",
                streaming: false,
              }),
              expect.objectContaining({
                type: "file_change",
                status: "completed",
                fileName: "a.ts",
                diffStr: "@@ -1,1 +1,1 @@\n-old\n+new",
              }),
            ]),
          );
        }),
      ),
  );

  it.effect("round-trips the selected permission response and completes its tool", () =>
    scenario(
      "glm-permission",
      Effect.fnUntraced(function* (t) {
        const response = {
          decision: "allow",
          permissionUpdates: [
            {
              type: "addRules",
              behavior: "allow",
              rules: [{ toolName: "Edit", ruleContent: "a.ts" }],
            },
          ],
        };
        const tool = { toolName: "Edit", toolCallId: "edit", input: { file_path: "a.ts" } };
        yield* t.event("tool.updated", { kind: "scheduled", ...tool });
        const { request, pending, respond } = yield* t.interaction(
          "interaction/requestPermission",
          {
            ...tool,
            reason: "Edit a.ts?",
            riskLevel: "medium",
            options: [
              {
                optionId: "allow-project",
                kind: "allow_always",
                name: "Allow for this project",
                response,
              },
            ],
          },
        );
        expect(request).toMatchObject({
          kind: "file-change",
          nativeRequestRef: { nativeId: "native-request" },
        });
        expect(pending.turnItems.find((i) => i.type === "approval_request")).toMatchObject({
          requestId: request.id,
          status: "waiting",
          options: [{ decision: "acceptAlways" }, { decision: "decline" }],
        });
        expect(yield* respond("acceptAlways")).toEqual({ id: "reverse-id", result: response });
        yield* t.event("tool.updated", {
          kind: "result",
          toolCallId: "edit",
          duration: 2,
          result: { success: true, content: "Edited" },
        });
        const final = yield* t.finish();
        expect(final.runtimeRequests).toMatchObject([{ id: request.id, status: "resolved" }]);
        expect(final.turnItems.find((i) => i.nativeItemRef?.nativeId === "edit")).toMatchObject({
          status: "completed",
        });
      }),
    ),
  );

  it.effect("returns single and multiple native answers for AskUserQuestion", () =>
    scenario(
      "glm-questions",
      Effect.fnUntraced(function* (t) {
        const options = [
          { label: "First", value: "a" },
          { label: "Second", value: "b" },
        ];
        const questions = [
          { header: "Mode", question: "Which mode?", options },
          { header: "Targets", question: "Which targets?", multiSelect: true, options },
        ];
        const { request, pending, respond } = yield* t.interaction("interaction/requestUserInput", {
          toolName: "AskUserQuestion",
          questions,
        });
        expect(pending.turnItems.find((i) => i.type === "user_input_request")).toMatchObject({
          requestId: request.id,
          questions: questions.map((q) => ({ ...q, id: q.question })),
        });
        expect(
          yield* respond("accept", { "Which mode?": ["b"], "Which targets?": ["a", "b"] }),
        ).toEqual({
          id: "reverse-id",
          result: {
            action: "accept",
            content: { answers: { "Which mode?": "b", "Which targets?": ["a", "b"] } },
          },
        });
        expect((yield* t.finish()).runtimeRequests).toMatchObject([
          { id: request.id, status: "resolved" },
        ]);
      }),
    ),
  );

  it.effect("projects an ExitPlanMode proposal and forwards plan approval", () =>
    scenario(
      "glm-plan",
      Effect.fnUntraced(function* (t) {
        const markdown = "# Proposed change\n\nAdd the missing test.";
        const { pending, request, respond } = yield* t.interaction("interaction/requestUserInput", {
          toolName: "ExitPlanMode",
          schema: { interaction: "plan_approval" },
          input: { plan: markdown },
        });
        expect(pending.plans).toMatchObject([{ kind: "proposed_plan", markdown }]);
        expect(pending.turnItems.find((i) => i.type === "proposed_plan")).toMatchObject({
          planId: pending.plans[0]!.id,
          markdown,
        });
        expect(request.responseCapability).toMatchObject({ type: "live", supportsFeedback: true });
        expect(yield* respond("accept")).toEqual({
          id: "reverse-id",
          result: { action: "accept", content: { answer: "approve" } },
        });
        expect((yield* t.finish()).runtimeRequests).toMatchObject([
          { id: request.id, status: "resolved" },
        ]);
      }),
      true,
    ),
  );

  it.effect("projects error 1308 and the subscription's reset time onto the thread", () =>
    scenario(
      "glm-limit",
      Effect.fnUntraced(function* (t) {
        yield* t.finish({ providerErrorCode: "1308" });
        const shell = yield* t.orch.getShellSnapshot();
        expect(shell.threads.find((row) => row.id === threadId)).toMatchObject({
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAt,
        });
      }),
    ),
  );

  it.effect("rejects a conversation rollback before restoring the workspace checkpoint", () =>
    scenario(
      "glm-rollback",
      Effect.fnUntraced(function* (t) {
        const path = yield* Path.Path;
        const file = path.join(t.workspace.workspacePath, "README.md");
        const final = yield* t.finish();
        const baseline = final.checkpoints.find((c) => c.ordinalWithinScope === 0);
        assert.isDefined(baseline);
        expect(baseline.status).toBe("ready");
        yield* t.fs.writeFileString(file, "Keep this edit.\n");
        const commandId = CommandId.make("rewind");
        const rejected = yield* Effect.flip(
          t.orch.dispatch({
            type: "checkpoint.rollback",
            threadId,
            commandId,
            checkpointId: baseline.id,
            scopeId: baseline.scopeId,
            restoreFiles: true,
          }),
        );
        expect(rejected).toMatchObject({
          commandId,
          cause: { _tag: "CommandPolicyCapabilityUnsupportedError", capability: "rollback" },
        });
        const after = yield* t.projection;
        expect(after.runs).toMatchObject([{ status: "completed" }]);
        expect(yield* t.fs.readFileString(file)).toBe("Keep this edit.\n");
      }),
    ),
  );
});
