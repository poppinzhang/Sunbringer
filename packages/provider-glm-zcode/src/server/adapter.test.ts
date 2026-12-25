import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { GLM_ZCODE_DRIVER_KIND } from "../settings.ts";
import { makeGlmZcodeAdapter, type GlmZcodeAdapterHooks } from "./adapter.ts";
import {
  accountProviderIdForFamily,
  staticProviderIdForFamily,
  type GlmZcodeCredential,
} from "./credentials.ts";
import { GlmZcodePatError } from "./pat.ts";
import { makeZCodeAppServerConnection } from "./protocol.ts";
import { fallbackGlmZcodeModels } from "./runtime.ts";

const instanceId = ProviderInstanceId.make("glm-fixture");
const providerSessionId = ProviderSessionId.make("provider-session");
const threadId = ThreadId.make("thread");
const oauth = {
  mode: "oauth",
  family: "zai",
  user: { userId: "user" },
  rawFamilyToken: "raw",
  zcodeJwtToken: "product",
  generation: 1,
  sessionRevision: "revision",
  accountIdentity: "account",
} as const;
const staticAuth = {
  mode: "api-key",
  family: "bigmodel",
  apiKey: "fixture",
  generation: 2,
} as const;
const modelSelection = { instanceId, model: "default" };
type Policy = ProviderAdapter.ProviderAdapterRuntimePolicy;
type Event = ProviderAdapter.ProviderAdapterEvent;
const platform = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(McpProviderSessions.layer),
);
const decode = Schema.decodeSync(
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
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const bytes = new TextEncoder();
const isAdapterEvent = Schema.is(ProviderAdapter.ProviderAdapterEvent);

const harness = Effect.fn("test.GlmZcode.harness")(function* (
  opts: {
    auth?: GlmZcodeCredential;
    policy?: Partial<Policy>;
    mcp?: boolean;
    patError?: "network" | "timeout" | "disabled";
    holdThoughtLevel?: boolean;
    missing?: "auth" | "runtime";
    rejectSend?: boolean;
    resetAt?: string;
    getLimits?: () => ServerProviderUsageLimits | undefined;
    refreshLimits?: Effect.Effect<ServerProviderUsageLimits | undefined>;
    resumeMessages?: readonly {
      info: {
        messageId: string;
        sessionId: string;
        role: "user" | "assistant";
        agent: string;
        time: { created: number; completed?: number };
      };
      parts: readonly unknown[];
    }[];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const realCwd = yield* fs.realPath(dir);
  const alias = dir + "/alias";
  yield* fs.symlink(dir, alias);
  const policy: Policy = {
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: alias,
    ...opts.policy,
  };
  const auth = opts.auth ?? oauth;
  const providerId =
    auth.mode === "oauth"
      ? accountProviderIdForFamily(auth.family)
      : staticProviderIdForFamily(auth.family);
  const sid = "native-session";
  let seq = 0;
  let selected = { providerId, modelId: "GLM-5.3", options: { reasoningLevel: "high" } };
  let mode: "build" | "edit" | "yolo" = "build";
  let planEnabled = false;
  const resumeMessages = opts.resumeMessages ?? [
    {
      info: {
        messageId: "msg-head",
        sessionId: sid,
        role: "assistant" as const,
        agent: "build",
        time: { created: 1, completed: 2 },
      },
      parts: [],
    },
  ];
  let completed = 0;
  let authRequired = 0;
  const catalogs: (readonly ServerProviderModel[])[] = [];
  const recoveries: unknown[] = [];
  const requests: ReturnType<typeof decode>[] = [];
  const replies = yield* Queue.unbounded<ReturnType<typeof decode>>();
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const exitCode = yield* Deferred.make<number>();
  const crash = (code: number) =>
    Effect.all([Deferred.succeed(exitCode, code), Queue.end(stdout)]).pipe(Effect.asVoid);
  const push = (frame: unknown) => Queue.offer(stdout, bytes.encode(encode(frame) + "\n"));
  const setterEntered = yield* Deferred.make<void>();
  const releaseSetter = yield* Deferred.make<void>();
  const row = (modelId: string, defaultLevel: string) => ({
    ref: { providerId, modelId },
    label: modelId,
    reasoning: { levels: ["high", "max"].map((value) => ({ value, label: value })), defaultLevel },
    properties: {
      inputFormat: {
        supportsText: true,
        supportsImage: true,
        supportsPdf: false,
        supportsVideo: false,
        supportsAudio: false,
      },
      outputFormat: { supportsText: true },
    },
  });
  const snapshot = (full: boolean, sessionId = sid) => ({
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId,
      workspace: { workspaceKey: realCwd, workspacePath: realCwd },
      sessionKind: "interactive",
      title: "fixture",
      mode,
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
      model: selected,
    },
    settings: {
      model: {
        current: selected,
        available: full
          ? [
              row("GLM-5.3", "max"),
              row("GLM-5.3-Flash", "high"),
              { ...row("Other", "high"), ref: { providerId: "another-account", modelId: "Other" } },
            ]
          : [row(selected.modelId, "high")],
      },
      thoughtLevel: { enabled: true, current: selected.options.reasoningLevel, available: [] },
      mode: { current: mode },
    },
    projection: {
      sessionId,
      mode,
      status: "idle",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 100000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages: sessionId === sid ? resumeMessages : [],
  });
  const work = Effect.fnUntraced(function* (chunk: Uint8Array) {
    const frame = decode(new TextDecoder().decode(chunk));
    if (!frame.method) {
      yield* Queue.offer(replies, frame);
      return;
    }
    requests.push(frame);
    const p = frame.params ?? {};
    let result: unknown;
    switch (frame.method) {
      case "provider/updateAccountConfig":
        result = { receivedRevision: p.revision, providerCount: 2, status: "received" };
        break;
      case "session/create":
        selected = p.model as typeof selected;
        if (p.mode === "build" || p.mode === "edit" || p.mode === "yolo") {
          mode = p.mode;
          planEnabled = false;
        } else if (p.mode === "plan") {
          planEnabled = true;
        }
        result = snapshot(true);
        break;
      case "session/resume":
        result = snapshot(true, String(p.sessionId));
        break;
      case "session/subscribe":
        result = { sessionId: p.sessionId, eventSeq: seq, events: [], snapshot: snapshot(false) };
        break;
      case "session/setThoughtLevel":
        if (opts.holdThoughtLevel) {
          yield* Deferred.succeed(setterEntered, undefined);
          yield* Deferred.await(releaseSetter);
        }
        selected = { ...selected, options: { reasoningLevel: String(p.thoughtLevel) } };
        result = snapshot(false);
        break;
      case "session/setModel":
        selected = p.model as typeof selected;
        result = snapshot(false);
        break;
      case "session/setMode":
        // Mirrors ZCode resolveExecutionState: plan toggles planEnabled while base modes clear it.
        if (p.mode === "plan") {
          planEnabled = true;
        } else if (p.mode === "build" || p.mode === "edit" || p.mode === "yolo") {
          mode = p.mode;
          planEnabled = false;
        }
        result = snapshot(false);
        break;
      case "session/send":
        if (opts.rejectSend) {
          yield* push({ id: frame.id, error: { code: -32010, message: "Rejected send" } });
          return;
        }
        result = { sessionId: p.sessionId, accepted: true, stateRevision: 1 };
        break;
      case "session/compact":
        result = {
          response: "Compacting",
          compact: { state: "accepted" },
          snapshot: snapshot(false),
        };
        break;
      case "session/close":
        result = { closed: true };
        break;
      case "session/fork":
        result = {
          forkedSessionId: "fork",
          parentSessionId: sid,
          response: "Forked",
          snapshot: snapshot(false, "fork"),
        };
        break;
      case "session/stop":
        result = {};
        break;
      default:
        throw new Error("Unexpected worker method " + frame.method);
    }
    yield* push({ id: frame.id, result });
  });
  const hooks: GlmZcodeAdapterHooks = {
    prepareProcess: Effect.succeed({
      auth: opts.missing === "auth" ? undefined : auth,
      env: { TEST: "isolated" },
      runtime:
        opts.missing === "runtime"
          ? undefined
          : {
              command: "node",
              argsPrefix: ["/fixture/zcode.cjs"],
              extraEnv: {},
              runtimePath: "/fixture/zcode.cjs",
              executablePath: "node",
              builtinConfigPath: "/fixture/catalog",
              builtinRevision: "builtin",
              basedOnZCodeBuiltinRevision: "builtin",
              version: "4.0",
              sourceKind: "desktop",
              models: fallbackGlmZcodeModels,
            },
    }),
    onCatalogUpdated: (models) =>
      Effect.sync(() => {
        catalogs.push(models);
      }),
    onAuthRequired: Effect.sync(() => {
      authRequired++;
    }),
    onTurnCompleted: Effect.sync(() => {
      completed++;
    }),
    getResetAt: () => opts.resetAt ?? "2030-12-01T00:00:00.000Z",
    ...(opts.getLimits ? { getLimits: opts.getLimits } : {}),
    ...(opts.refreshLimits ? { refreshLimits: opts.refreshLimits } : {}),
    patManager: {
      resolve: (credential, recovery) =>
        Effect.suspend(() => {
          recoveries.push(recovery);
          if (opts.patError) return Effect.fail(new GlmZcodePatError({ reason: opts.patError }));
          return Effect.succeed({
            credential,
            apiKey: "pat-" + recoveries.length,
            apiKeyId: "key-id",
            accountScope: "b".repeat(64),
            businessToken: "private",
            expiresAtMs: 300000,
          });
        }),
    },
  };
  let spawnedEnv: NodeJS.ProcessEnv | undefined;
  const adapter = yield* makeGlmZcodeAdapter({
    instanceId,
    hooks,
    connectionFactory: (spawn, handlers) => {
      spawnedEnv = spawn.env;
      expect(spawn).toMatchObject({
        command: "node",
        args: ["/fixture/zcode.cjs"],
        cwd: realCwd,
        env: { TEST: "isolated" },
      });
      return makeZCodeAppServerConnection(
        {
          stdin: Sink.forEach(work).pipe(Sink.mapEffect(() => crash(0))),
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.empty,
          exitCode: Deferred.await(exitCode),
          terminate: crash(137),
        },
        handlers,
      );
    },
  });
  if (opts.mcp)
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("test"),
      threadId,
      providerSessionId,
      providerInstanceId: instanceId,
      endpoint: "http://fixture.invalid/mcp",
      authorizationHeader: "Bearer fixture",
      browserToolsAvailable: false,
    });
  const open = adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy: policy,
  });
  const event = (
    type: string,
    payload: unknown,
    ids: { sessionId?: string; turnId?: string } = {},
  ) => {
    const n = ++seq;
    return push({
      method: "session/event",
      params: {
        eventId: "e" + n,
        seq: n,
        timestamp: n,
        turnId: "native-turn",
        sessionId: sid,
        ...ids,
        type,
        payload,
      },
    });
  };
  const begin = Effect.gen(function* () {
    const runtime = yield* open;
    const observed: Event[] = [];
    const queue = yield* Queue.unbounded<Event>();
    yield* runtime.events.pipe(
      Stream.runForEach((e) => {
        expect(isAdapterEvent(e)).toBe(true);
        observed.push(e);
        return Queue.offer(queue, e);
      }),
      Effect.forkScoped,
    );
    const take = <K extends Event["type"]>(
      type: K,
      filter?: (e: Extract<Event, { type: K }>) => boolean,
    ) =>
      Effect.gen(function* () {
        while (true) {
          const e = yield* Queue.take(queue);
          if (e.type === type) {
            const match = e as Extract<Event, { type: K }>;
            if (!filter || filter(match)) return match;
          }
        }
      });
    const thread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy: policy });
    const turn = turnInput(thread, policy);
    return { runtime, observed, take, thread, turn, start: runtime.startTurn(turn) };
  });
  return {
    open,
    begin,
    event,
    requests,
    replies: Queue.take(replies),
    push,
    crash,
    catalogs,
    recoveries,
    selected: () => selected,
    state: () => ({ mode, planEnabled }),
    clearPlanEnabled: () => {
      planEnabled = false;
    },
    spawnedEnv: () => spawnedEnv,
    authRequired: () => authRequired,
    completed: () => completed,
    realCwd,
    sid,
    providerId,
    setterEntered: Deferred.await(setterEntered),
    releaseSetter: Deferred.succeed(releaseSetter, undefined),
  };
});
function turnInput(
  thread: OrchestrationV2ProviderThread,
  policy: Policy,
): ProviderAdapter.ProviderAdapterTurnInput {
  const at = DateTime.makeUnsafe(1);
  return {
    threadId,
    runId: RunId.make("run"),
    attemptId: RunAttemptId.make("attempt"),
    rootNodeId: NodeId.make("root"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    providerThread: thread,
    modelSelection,
    runtimePolicy: policy,
    message: {
      messageId: MessageId.make("input"),
      text: "Review this.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    appThread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Test",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: policy.runtimeMode,
      interactionMode: policy.interactionMode,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: thread.id,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  };
}
const started = { inputId: "input", input: "Review this.", turnNumber: 0 };
const done = {
  inputId: "input",
  response: "Reviewed.",
  tokenCount: 21,
  toolCallCount: 1,
  duration: 20,
  resultType: "success",
  usage: { inputTokens: 12, outputTokens: 9, cacheReadTokens: 2, reasoningTokens: 4 },
};
const headers = (h: Effect.Success<ReturnType<typeof harness>>, recovery = {}) => ({
  sessionId: h.sid,
  requestId: "lookup",
  workspace: { workspaceKey: h.realCwd, workspacePath: h.realCwd },
  modelSelection: h.selected(),
  providerId: h.providerId,
  reason: "model-request",
  ...recovery,
});
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(platform));

it.effect(
  "runs an OAuth turn over stdio and keeps the full catalog, exact credentials, streamed tool input, diff, and usage",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness({ mcp: true });
        const s = yield* h.begin;
        const [account, create, subscribe] = h.requests;
        expect(account).toMatchObject({
          method: "provider/updateAccountConfig",
          params: {
            basedOnZCodeBuiltinRevision: "builtin",
            providers: { [h.providerId]: { access: { type: "zhipu-account", entitled: true } } },
            states: {
              [h.providerId]: { current: true, entitled: true },
              "account:bigmodel-individual-coding-plan": {
                current: false,
                entitled: false,
                availability: "unavailable",
                unavailableReason: "not-authenticated",
              },
            },
          },
        });
        expect(create).toMatchObject({
          method: "session/create",
          params: {
            workspace: { workspaceKey: h.realCwd, workspacePath: h.realCwd },
            model: {
              providerId: h.providerId,
              modelId: "GLM-5.3",
              options: { reasoningLevel: "high" },
            },
            thoughtLevel: "high",
            mcpServers: [
              {
                type: "http",
                url: "http://fixture.invalid/mcp",
                headers: [{ name: "Authorization", value: "Bearer fixture" }],
              },
            ],
          },
        });
        expect(subscribe?.method).toBe("session/subscribe");
        expect(h.catalogs.map((c) => c.map((m) => m.slug))).toEqual([["GLM-5.3", "GLM-5.3-Flash"]]);
        expect(h.catalogs[0]?.[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
          id: "reasoningLevel",
          currentValue: "max",
        });
        yield* s.start;
        expect(h.requests.at(-1)).toMatchObject({
          method: "session/send",
          params: {
            modelSelection: {
              providerId: h.providerId,
              modelId: "GLM-5.3",
              options: { reasoningLevel: "max" },
            },
          },
        });
        yield* h.event("turn.started", started);
        const first = yield* s.take(
          "provider_turn.updated",
          (e) => e.providerTurn.status === "running",
        );
        expect(first.providerTurn.nativeTurnRef).toMatchObject({
          nativeId: "native-turn",
          ordinal: 0,
          strength: "strong",
        });
        const recovery = {
          expectedAccountScope: "b".repeat(64),
          rejectedProjectTokenFingerprint: "a".repeat(64),
        };
        for (const [i, args] of [{}, recovery].entries()) {
          yield* h.push({
            id: i + 100,
            method: "interaction/requestProviderRuntimeHeaders",
            params: headers(h, args),
          });
          expect(yield* h.replies).toEqual({
            id: i + 100,
            result: {
              headersApplied: true,
              requestAuth: {
                apiKey: "pat-" + (i + 1),
                apiKeyId: "key-id",
                accountScope: "b".repeat(64),
              },
            },
          });
        }
        expect(h.recoveries).toEqual([{}, recovery]);
        yield* h.event("model.streaming", {
          kind: "reasoning_delta",
          assistantMessageId: "m",
          partId: "r",
          delta: "Thinking",
        });
        yield* h.event("model.streaming", {
          kind: "text_delta",
          assistantMessageId: "m",
          delta: "Review",
        });
        yield* h.event("model.streaming", {
          kind: "tool_call",
          toolCallId: "edit",
          input: { file_path: "a.ts" },
        });
        yield* h.event("tool.updated", {
          kind: "scheduled",
          toolName: "Edit",
          toolCallId: "edit",
          inputOmitted: true,
          inputRef: "model_stream",
        });
        yield* h.event("tool.updated", { kind: "started", toolCallId: "edit", startedAt: 5 });
        yield* h.event("tool.updated", {
          kind: "scheduled",
          toolName: "Bash",
          toolCallId: "sh",
          input: { command: "pwd" },
        });
        yield* h.event("tool.updated", { kind: "progress", toolCallId: "sh", stdoutTail: "abc" });
        yield* h.event("tool.updated", {
          kind: "progress",
          toolCallId: "sh",
          stdoutTail: "abcdef",
        });
        yield* h.event("tool.updated", {
          kind: "result",
          toolCallId: "sh",
          duration: 3,
          result: { success: true, content: "abcdef" },
        });
        yield* h.event("tool.updated", {
          kind: "result",
          toolCallId: "edit",
          duration: 5,
          result: {
            success: true,
            display: {
              kind: "file_diff",
              filePath: "a.ts",
              additions: 1,
              deletions: 1,
              structuredPatch: [
                { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] },
              ],
            },
          },
        });
        yield* h.event("turn.completed", done);
        expect(yield* s.take("turn.terminal")).toMatchObject({
          status: "completed",
          threadDisposition: "reusable",
        });
        const items = s.observed.flatMap((e) =>
          e.type === "turn_item.updated" ? [e.turnItem] : [],
        );
        expect(items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "reasoning", text: "Thinking", streaming: false }),
            expect.objectContaining({
              title: "Edit",
              status: "pending",
              input: { file_path: "a.ts" },
            }),
            expect.objectContaining({
              type: "file_change",
              fileName: "a.ts",
              additions: 1,
              diffStr: "@@ -1,1 +1,1 @@\n-a\n+b",
              status: "completed",
            }),
          ]),
        );
        expect(
          s.observed.flatMap((e) => (e.type === "command_output.delta" ? [e.chunk] : [])),
        ).toEqual(["abc", "def"]);
        expect(
          s.observed.flatMap((e) =>
            e.type === "message.updated" && !e.message.streaming ? [e.message.text] : [],
          ),
        ).toEqual(["Reviewed."]);
        expect(s.observed).toContainEqual(
          expect.objectContaining({
            type: "provider_turn.updated",
            providerTurn: expect.objectContaining({
              status: "completed",
              tokenUsage: expect.objectContaining({
                usedTokens: 21,
                inputTokens: 12,
                outputTokens: 9,
                cachedInputTokens: 2,
                reasoningOutputTokens: 4,
              }),
            }),
          }),
        );
        expect(h.completed()).toBe(1);
        expect(h.catalogs).toHaveLength(1);
      }),
    ),
);

it.effect("runs static-key sessions without an account overlay or host credential exchange", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness({ auth: staticAuth });
      const s = yield* h.begin;
      yield* s.start;
      yield* h.event("turn.started", started);
      yield* h.event("turn.completed", done);
      expect(yield* s.take("turn.terminal")).toMatchObject({ status: "completed" });
      expect(h.requests.map((r) => r.method)).not.toContain("provider/updateAccountConfig");
      expect(h.requests[0]).toMatchObject({
        params: { model: { providerId: "sunbringer-bigmodel-api" }, mcpServers: [] },
      });
      expect(h.recoveries).toEqual([]);
    }),
  ),
);
const permission = {
  sessionId: "native-session",
  turnId: "native-turn",
  requestId: "permission",
  toolName: "Edit",
  toolCallId: "editor",
  reason: "Edit a.ts?",
  input: { file_path: "a.ts" },
  riskLevel: "medium",
  options: [
    {
      optionId: "native-project-allow",
      kind: "allow_always",
      name: "Allow for this project",
      response: {
        decision: "allow",
        permissionUpdates: [
          {
            type: "addRules",
            behavior: "allow",
            rules: [{ toolName: "Edit", ruleContent: "a.ts" }],
          },
        ],
      },
    },
  ],
};
it.effect(
  "deduplicates reannounced approvals, preserves persistent options, and replies to the latest wire ID",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        yield* s.take("provider_turn.updated", (e) => e.providerTurn.status === "running");
        yield* h.push({ id: "old", method: "interaction/requestPermission", params: permission });
        const pending = yield* s.take("runtime_request.updated");
        expect(pending.runtimeRequest).toMatchObject({
          kind: "file-change",
          nativeRequestRef: { nativeId: "permission" },
        });
        const card = (yield* s.take("turn_item.updated")).turnItem;
        expect(card).toMatchObject({
          type: "approval_request",
          options: [
            { decision: "acceptAlways", label: "Allow for this project" },
            { decision: "decline", label: "Decline" },
          ],
        });
        yield* h.push({ id: "new", method: "interaction/requestPermission", params: permission });
        // The preferences response fences the reverse-ID update on the same ordered wire.
        yield* h.push({
          id: "barrier",
          method: "session/readReplyLanguage",
          params: { sessionId: h.sid },
        });
        expect((yield* h.replies).id).toBe("barrier");
        yield* s.runtime.respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "acceptAlways",
        });
        expect(yield* h.replies).toEqual({ id: "new", result: permission.options[0]!.response });
        expect(
          s.observed.filter(
            (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
          ),
        ).toHaveLength(1);
        yield* h.push({
          id: "decline",
          method: "interaction/requestPermission",
          params: { ...permission, requestId: "p2" },
        });
        const second = yield* s.take(
          "runtime_request.updated",
          (e) => e.runtimeRequest.status === "pending",
        );
        yield* s.runtime.respondToRuntimeRequest({
          requestId: second.runtimeRequest.id,
          decision: "decline",
        });
        expect(yield* h.replies).toMatchObject({ id: "decline", result: { decision: "deny" } });
        yield* h.event("turn.completed", done);
        yield* s.take("turn.terminal");
      }),
    ),
);
it.effect(
  "returns structured answers keyed by the exact question text with native values and multi-select arrays",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        const choices = [
          { label: "Readable A", value: "a" },
          { label: "Readable B", value: "b" },
        ];
        for (const action of ["accept", "decline", "cancel"] as const) {
          yield* h.push({
            id: action,
            method: "interaction/requestUserInput",
            params: {
              requestId: "ask-" + action,
              sessionId: h.sid,
              turnId: "native-turn",
              questions: [
                { header: "First", question: "Which one?", options: choices },
                {
                  header: "Second",
                  question: "Which labels?",
                  options: choices,
                  multiSelect: true,
                },
              ],
            },
          });
          const request = (yield* s.take(
            "runtime_request.updated",
            (e) => e.runtimeRequest.status === "pending",
          )).runtimeRequest;
          const card = (yield* s.take(
            "turn_item.updated",
            (e) => e.turnItem.type === "user_input_request" && e.turnItem.status === "waiting",
          )).turnItem;
          expect(card).toMatchObject({
            questions: [
              { id: "Which one?", options: choices.map((c) => ({ ...c, description: c.label })) },
              { id: "Which labels?", multiSelect: true },
            ],
          });
          yield* s.runtime.respondToRuntimeRequest({
            requestId: request.id,
            decision: action,
            ...(action === "accept"
              ? { answers: { "Which one?": ["a"], "Which labels?": ["a", "b"], unasked: "ignore" } }
              : {}),
          });
          expect(yield* h.replies).toEqual({
            id: action,
            result:
              action === "accept"
                ? {
                    action,
                    content: {
                      answers: {
                        "Which one?": "a",
                        "Which labels?": ["a", "b"],
                      },
                    },
                  }
                : { action },
          });
        }
        yield* h.event("turn.completed", done);
        yield* s.take("turn.terminal");
      }),
    ),
);
it.effect(
  "publishes ExitPlanMode's plan and sends the native approval, feedback, and decline results",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness({ policy: { interactionMode: "plan" } });
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        for (const [id, decision, feedback, result] of [
          ["approve", "accept", undefined, { action: "accept", content: { answer: "approve" } }],
          [
            "feedback",
            "decline",
            "Add tests first.",
            { action: "accept", content: { answer: "Add tests first." } },
          ],
          ["decline", "decline", undefined, { action: "decline" }],
        ] as const) {
          yield* h.push({
            id,
            method: "interaction/requestUserInput",
            params: {
              requestId: id,
              sessionId: h.sid,
              turnId: "native-turn",
              schema: { interaction: "plan_approval" },
              toolName: "ExitPlanMode",
              input: { plan: "# First step" },
            },
          });
          expect((yield* s.take("plan.updated")).plan).toMatchObject({
            kind: "proposed_plan",
            markdown: "# First step",
          });
          const request = (yield* s.take("runtime_request.updated")).runtimeRequest;
          expect(request.responseCapability).toMatchObject({
            type: "live",
            supportsFeedback: true,
          });
          yield* s.runtime.respondToRuntimeRequest({
            requestId: request.id,
            decision,
            ...(feedback ? { feedback } : {}),
          });
          expect(yield* h.replies).toEqual({ id, result });
        }
        yield* h.event("turn.completed", done);
        yield* s.take("turn.terminal");
      }),
    ),
);
it.effect.each([
  ["1308", 429, "Spent allowance", "usage_limit", "2030-12-01T00:00:00.000Z"],
  ["1310", 429, "Resets 2030-12-01 10:00:00", "usage_limit", "2030-12-01T02:00:00.000Z"],
  ["401", 401, "Invalid credential", "permission_error", undefined],
  ["1261", 400, "Context window exceeded", "validation_error", undefined],
] as const)(
  "classifies provider failure %s and settles the turn",
  ([code, statusCode, message, failureClass, resetAt]) =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        yield* h.event("tool.updated", {
          kind: "scheduled",
          toolCallId: "cmd",
          toolName: "Bash",
          input: { command: "pwd" },
        });
        yield* h.event("turn.failed", {
          error: {
            type: "ModelError",
            message,
            code: "model_request_failed",
            attribution: { providerErrorCode: code, statusCode },
          },
          turnPhase: "processing_input",
          inputId: "input",
        });
        expect(yield* s.take("turn.terminal")).toMatchObject({
          status: "failed",
          failure: {
            code,
            class: failureClass,
            ...(resetAt ? { resetAt, quotaExhausted: true } : {}),
          },
        });
        expect(
          s.observed.some((e) => e.type === "turn_item.updated" && e.turnItem.status === "failed"),
        ).toBe(true);
        expect(h.authRequired()).toBe(statusCode === 401 ? 1 : 0);
      }),
    ),
);
it.effect.each(["network", "timeout", "disabled"] as const)(
  "handles a %s PAT lookup without disclosing credentials",
  (reason) =>
    run(
      Effect.gen(function* () {
        const h = yield* harness({ patError: reason });
        const s = yield* h.begin;
        yield* s.start;
        yield* h.push({
          id: "credential",
          method: "interaction/requestProviderRuntimeHeaders",
          params: headers(h),
        });
        const reply = yield* h.replies;
        if (reason === "disabled")
          expect(reply).toMatchObject({ result: { headersApplied: false } });
        else
          expect(reply).toMatchObject({
            error: {
              code: -32033,
              message:
                reason === "timeout" ? "project_token_timeout" : "project_token_network_error",
            },
          });
        expect(h.authRequired()).toBe(reason === "disabled" ? 1 : 0);
        yield* h.event("turn.completed", done);
        yield* s.take("turn.terminal");
      }),
    ),
);
it.effect(
  "defers an early Stop until the matching turn starts, sends it once, and maps cancellation",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.start;
        const pending = (yield* s.take("provider_turn.updated")).providerTurn;
        const interrupt = s.runtime.interruptTurn({
          providerThread: s.thread,
          providerTurnId: pending.id,
        });
        yield* interrupt;
        expect(h.requests.some((r) => r.method === "session/stop")).toBe(false);
        yield* h.event("turn.started", { ...started, inputId: "previous" }, { turnId: "previous" });
        yield* h.event("turn.started", started);
        yield* s.take("provider_turn.updated", (e) => e.providerTurn.status === "running");
        yield* interrupt;
        yield* h.event("turn.completed", { ...done, response: "", resultType: "cancelled" });
        expect(yield* s.take("turn.terminal")).toMatchObject({ status: "interrupted" });
        expect(h.requests.filter((r) => r.method === "session/stop")).toHaveLength(1);
      }),
    ),
);
it.effect("cancels an undispatched turn while settings are pending", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness({ holdThoughtLevel: true });
      const s = yield* h.begin;
      const start = yield* s.start.pipe(Effect.forkChild);
      yield* h.setterEntered;
      const turn = (yield* s.take("provider_turn.updated")).providerTurn;
      yield* s.runtime.interruptTurn({ providerThread: s.thread, providerTurnId: turn.id });
      yield* h.releaseSetter;
      yield* Fiber.join(start);
      expect(yield* s.take("turn.terminal")).toMatchObject({
        status: "interrupted",
        promptDropped: true,
      });
      expect(h.requests.map((r) => r.method)).not.toContain("session/send");
      expect(h.requests.map((r) => r.method)).not.toContain("session/stop");
    }),
  ),
);
it.effect(
  "settles every open tool, question and approval before the broken terminal on worker exit",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        for (const id of ["first", "second"])
          yield* h.event("tool.updated", {
            kind: "started",
            toolCallId: id,
            toolName: "Bash",
            startedAt: 5,
          });
        yield* h.push({ id: "p", method: "interaction/requestPermission", params: permission });
        yield* h.push({
          id: "q",
          method: "interaction/requestUserInput",
          params: {
            sessionId: h.sid,
            requestId: "q",
            questions: [
              { question: "Where?", header: "Folder", options: [{ value: "a", label: "A" }] },
            ],
          },
        });
        yield* s.take("runtime_request.updated", (e) => e.runtimeRequest.kind === "user_input");
        yield* h.crash(17);
        expect(yield* s.take("turn.terminal")).toMatchObject({
          status: "failed",
          threadDisposition: "broken",
          failure: { class: "transport_error" },
        });
        expect(
          s.observed.flatMap((e) =>
            e.type === "turn_item.updated" && e.turnItem.status === "failed"
              ? [e.turnItem.nativeItemRef?.nativeId]
              : [],
          ),
        ).toEqual(["first", "second"]);
        expect(
          s.observed.filter(
            (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "expired",
          ),
        ).toHaveLength(2);
        expect(
          s.observed.filter((e) => e.type === "node.updated" && e.node.status === "cancelled"),
        ).toHaveLength(2);
        expect(s.runtime.providerSession.status).toBe("error");
      }),
    ),
);
it.effect.each([
  ["approval-required", "default", "build", false],
  ["auto-accept-edits", "default", "edit", false],
  ["full-access", "default", "yolo", false],
  ["auto", "default", "build", false],
  ["full-access", "plan", "yolo", true],
] as const)(
  "maps %s in %s interaction mode to the native permission and plan state",
  ([runtimeMode, interactionMode, expectedBase, expectedPlan]) =>
    run(
      Effect.gen(function* () {
        const h = yield* harness({ policy: { runtimeMode, interactionMode } });
        yield* h.begin;
        expect(h.requests.find((r) => r.method === "session/create")?.params?.mode).toBe(
          expectedBase,
        );
        expect(h.state()).toEqual({ mode: expectedBase, planEnabled: expectedPlan });
      }),
    ),
);
it.effect(
  "switches settings, compacts, forks at head by message ID, rejects earlier-turn fork and rollback",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        const selection: ModelSelection = {
          instanceId,
          model: "GLM-5.3-Flash",
          options: [{ id: "reasoningLevel", value: "high" }],
        };
        yield* s.runtime.applyModelSelection!({
          providerThread: s.thread,
          modelSelection: selection,
        });
        expect(h.requests.slice(-2).map((r) => r.method)).toEqual([
          "session/setModel",
          "session/setThoughtLevel",
        ]);
        expect(h.catalogs).toHaveLength(1);
        yield* s.runtime.compactThread!({
          ...s.turn,
          modelSelection: selection,
          runtimePolicy: { ...s.turn.runtimePolicy, runtimeMode: "auto-accept-edits" },
          message: { ...s.turn.message, text: "/compact preserve key decisions" },
        });
        expect(h.requests.slice(-2)).toMatchObject([
          { method: "session/setMode", params: { mode: "edit" } },
          {
            method: "session/compact",
            params: { sessionId: h.sid, instructions: "preserve key decisions" },
          },
        ]);
        yield* h.event("turn.started", { ...started, turnNumber: 6, messageId: "msg-6" });
        yield* h.event("turn.completed", done);
        const turn = (yield* s.take(
          "provider_turn.updated",
          (e) => e.providerTurn.status === "completed",
        )).providerTurn;
        const updatedThread = (yield* s.take(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        )).providerThread;
        yield* s.take("turn.terminal");
        const before = h.requests.length;
        expect(
          (yield* Effect.flip(
            s.runtime.rollbackThread({
              providerThread: updatedThread,
              providerThreadTurns: [turn],
              target: {
                type: "thread_start",
                checkpointId: CheckpointId.make("checkpoint"),
                appRunOrdinal: 0,
              },
            }),
          ))._tag,
        ).toBe("ProviderAdapterRollbackThreadError");
        expect(h.requests).toHaveLength(before);
        const earlierTurn = {
          ...turn,
          id: "earlier-turn" as typeof turn.id,
          nativeTurnRef: {
            driver: GLM_ZCODE_DRIVER_KIND,
            nativeId: "t0",
            strength: "strong" as const,
          },
        };
        expect(
          (yield* Effect.flip(
            s.runtime.forkThread({
              sourceProviderThread: updatedThread,
              sourceProviderTurns: [earlierTurn, turn],
              providerTurnId: earlierTurn.id,
              targetThreadId: ThreadId.make("child-earlier"),
            }),
          ))._tag,
        ).toBe("ProviderAdapterForkThreadError");
        expect(h.requests).toHaveLength(before);
        const fork = yield* s.runtime.forkThread({
          sourceProviderThread: updatedThread,
          sourceProviderTurns: [turn],
          providerTurnId: turn.id,
          targetThreadId: ThreadId.make("child"),
        });
        expect(fork.nativeThreadRef?.nativeId).toBe("fork");
        expect(h.requests.find((r) => r.method === "session/fork")?.params).toEqual({
          sessionId: h.sid,
          target: { kind: "message", messageId: "msg-6" },
        });
        yield* s.runtime.unloadThread!({ providerThread: fork });
        yield* s.runtime.resumeThread({ providerThread: updatedThread });
        expect(
          h.requests.filter((r) => r.method === "session/resume").map((r) => r.params?.sessionId),
        ).toEqual(["fork", h.sid]);
        expect(h.requests.filter((r) => r.method === "session/subscribe")).toHaveLength(3);
        expect(h.catalogs).toHaveLength(3);
      }),
    ),
);
it.effect.each(["auth", "runtime"] as const)(
  "fails cleanly on missing %s before starting a worker",
  (missing) =>
    run(
      Effect.gen(function* () {
        const h = yield* harness({ missing });
        const error = yield* Effect.flip(h.open);
        expect(error).toMatchObject({
          _tag: "ProviderAdapterOpenSessionError",
          ...(missing === "auth" ? { requiresSignIn: true } : {}),
        });
        expect(h.authRequired()).toBe(missing === "auth" ? 1 : 0);
        expect(h.requests).toHaveLength(0);
      }),
    ),
);
it.effect("opens a persisted parent in a fresh worker and starts a turn on the returned fork", () =>
  run(
    Effect.gen(function* () {
      const source = yield* harness();
      const parent = yield* source.begin;
      yield* parent.start;
      yield* source.event("turn.started", { ...started, turnNumber: 3 });
      yield* source.event("turn.completed", done);
      const native = (yield* parent.take(
        "provider_turn.updated",
        (e) => e.providerTurn.status === "completed",
      )).providerTurn;
      const headThread = (yield* parent.take(
        "provider_thread.updated",
        (e) => e.providerThread.status === "idle",
      )).providerThread;
      const target = yield* harness();
      const runtime = yield* target.open;
      const child = yield* runtime.forkThread({
        sourceProviderThread: headThread,
        sourceProviderTurns: [native],
        providerTurnId: native.id,
        targetThreadId: threadId,
      });
      expect(child).toMatchObject({
        providerSessionId,
        status: "idle",
        nativeThreadRef: { nativeId: "fork" },
        forkedFrom: { providerTurnId: native.id },
      });
      expect(
        target.requests
          .filter((r) => r.method === "session/resume")
          .map((r) => r.params?.sessionId),
      ).toEqual([source.sid, "fork"]);
      yield* runtime.startTurn(turnInput(child, parent.turn.runtimePolicy));
      expect(target.requests.at(-1)).toMatchObject({
        method: "session/send",
        params: { sessionId: "fork" },
      });
      yield* target.event("turn.started", started, { sessionId: "fork" });
      yield* target.event("turn.completed", done, { sessionId: "fork" });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((e) => e.type === "turn.terminal"),
        Stream.runHead,
      );
      expect(terminal).toMatchObject({
        value: { status: "completed", providerThreadId: child.id },
      });
    }),
  ),
);
it.effect(
  "keeps attachment paths outside the workspace and sends native metadata for supported media",
  () =>
    run(
      Effect.gen(function* () {
        const h = yield* harness();
        const s = yield* h.begin;
        yield* s.runtime.startTurn({
          ...s.turn,
          message: {
            ...s.turn.message,
            attachments: [
              {
                id: "image1",
                type: "image",
                name: "canvas.png",
                sizeBytes: 42,
                mimeType: "image/png",
              },
              {
                id: "pdf1",
                type: "file",
                name: "invoice.pdf",
                sizeBytes: 67,
                mimeType: "application/pdf",
              },
            ],
          },
          appContext: [{ key: "note", text: "Review the canvas." }],
        });
        const params = h.requests.find((r) => r.method === "session/send")!.params!;
        expect(params.attachments).toEqual([
          {
            kind: "image",
            filename: "canvas.png",
            mimeType: "image/png",
            sizeBytes: 42,
            localPath: expect.stringMatching(/[/\\]attachments[/\\]image1$/),
          },
        ]);
        expect(params.content).toContain("invoice.pdf");
        expect(params.content).toContain("<external_note>Review the canvas.</external_note>");
        expect(params.content).not.toContain(h.realCwd);
        yield* h.event("turn.completed", done);
        yield* s.take("turn.terminal");
      }),
    ),
);
it.effect("preserves arbitrary native permission option IDs and offers an explicit decline", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness();
      const s = yield* h.begin;
      yield* s.start;
      const correct = { decision: "modify", modifiedInput: { file_path: "safe.ts" } };
      const params = {
        ...permission,
        options: [
          {
            optionId: "scoped:modify",
            kind: "modify",
            name: "Change destination",
            response: correct,
          },
          {
            optionId: "scoped:other",
            kind: "modify",
            name: "Elsewhere",
            response: { decision: "modify", modifiedInput: { file_path: "other.ts" } },
          },
        ],
      };
      yield* h.push({ id: 99, method: "interaction/requestPermission", params });
      const req = (yield* s.take("runtime_request.updated")).runtimeRequest;
      const item = (yield* s.take("turn_item.updated")).turnItem;
      expect(item).toMatchObject({
        type: "user_input_request",
        questions: [
          {
            options: [{ value: "scoped:modify" }, { value: "scoped:other" }, { label: "Decline" }],
          },
        ],
      });
      yield* s.runtime.respondToRuntimeRequest({
        requestId: req.id,
        answers: { permission: ["scoped:modify"] },
      });
      expect(yield* h.replies).toEqual({ id: 99, result: correct });
      yield* h.push({ id: 100, method: "interaction/requestPermission", params });
      expect(yield* h.replies).toEqual({ id: 100, result: correct });
      yield* h.event("turn.completed", done);
      yield* s.take("turn.terminal");
      expect(
        s.observed.filter(
          (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
        ),
      ).toHaveLength(1);
    }),
  ),
);

it.effect("keeps ZCode permission mode and planEnabled synchronized across mode transitions", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness({
        policy: { runtimeMode: "full-access", interactionMode: "default" },
      });
      const s = yield* h.begin;
      expect(h.state()).toEqual({ mode: "yolo", planEnabled: false });

      // Full access -> Supervised + Plan must reset permission mode to build before enabling plan.
      yield* s.runtime.startTurn({
        ...s.turn,
        runtimePolicy: {
          ...s.turn.runtimePolicy,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      });
      expect(h.state()).toEqual({ mode: "build", planEnabled: true });
      yield* h.event("turn.started", started);
      // Simulate ZCode clearing planEnabled when ExitPlanMode is approved without emitting state.updated.
      h.clearPlanEnabled();
      yield* h.event("turn.completed", done);
      yield* s.take("turn.terminal");

      // Next Plan turn must re-enable planEnabled even though the previous turn was also plan.
      yield* s.runtime.startTurn({
        ...s.turn,
        runtimePolicy: {
          ...s.turn.runtimePolicy,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      });
      expect(h.state()).toEqual({ mode: "build", planEnabled: true });
      yield* h.event("turn.started", { ...started, turnNumber: 1 }, { turnId: "t2" });
      yield* h.event("turn.completed", done, { turnId: "t2" });
      yield* s.take("turn.terminal");

      // Plan -> Supervised default must clear planEnabled.
      yield* s.runtime.startTurn({
        ...s.turn,
        runtimePolicy: {
          ...s.turn.runtimePolicy,
          runtimeMode: "approval-required",
          interactionMode: "default",
        },
      });
      expect(h.state()).toEqual({ mode: "build", planEnabled: false });
      yield* h.event("turn.started", { ...started, turnNumber: 2 }, { turnId: "t3" });
      yield* h.event("turn.completed", done, { turnId: "t3" });
      yield* s.take("turn.terminal");
    }),
  ),
);

it.effect(
  "refreshes quota on 1308 to populate resetAt, marks rejected send as promptDropped, and surfaces subagent approvals",
  () =>
    run(
      Effect.gen(function* () {
        const refreshedResetAt = "2035-08-01T09:00:00.000Z";
        let refreshes = 0;
        const h = yield* harness({
          resetAt: "",
          getLimits: () => undefined,
          refreshLimits: Effect.sync(() => {
            refreshes++;
            return {
              checkedAt: "2035-08-01T04:00:00.000Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session" as const,
                  label: "Session",
                  usedPercent: 100,
                  resetsAt: refreshedResetAt,
                },
              ],
            };
          }),
        });
        const s = yield* h.begin;
        yield* s.start;
        yield* h.event("turn.started", started);
        // Subagent approval should surface on the active parent turn instead of being silently denied.
        yield* h.push({
          id: 201,
          method: "interaction/requestPermission",
          params: {
            ...permission,
            requestId: "sub-perm",
            sessionId: "sub-session",
            origin: {
              kind: "subagent",
              agentId: "agent-1",
              agentType: "Explore",
              childSessionId: "sub-session",
              parentSessionId: h.sid,
            },
          },
        });
        const req = (yield* s.take("runtime_request.updated")).runtimeRequest;
        yield* s.runtime.respondToRuntimeRequest({ requestId: req.id, decision: "acceptAlways" });
        expect(yield* h.replies).toMatchObject({ id: 201, result: { decision: "allow" } });
        // Sliding shell output preview should emit only non-overlapping delta.
        yield* h.event("tool.updated", {
          kind: "scheduled",
          toolCallId: "sh1",
          toolName: "Bash",
          input: { command: "tail -f log" },
        });
        yield* h.event("tool.updated", {
          kind: "progress",
          toolCallId: "sh1",
          outputPreview: {
            text: "line1\nline2\n",
            fullText: "line1\nline2\n",
            totalLines: 2,
            totalBytes: 12,
            linesEstimated: false,
          },
        });
        yield* h.event("tool.updated", {
          kind: "progress",
          toolCallId: "sh1",
          outputPreview: {
            text: "line2\nline3\n",
            fullText: "line2\nline3\n",
            totalLines: 2,
            totalBytes: 12,
            linesEstimated: false,
          },
        });
        const d1 = yield* s.take("command_output.delta");
        const d2 = yield* s.take("command_output.delta");
        expect(d1.chunk).toBe("line1\nline2\n");
        expect(d2.chunk).toBe("line3\n");
        // Quota error 1308 with no timestamp triggers bounded quota refresh to populate resetAt.
        yield* h.event("turn.failed", {
          inputId: s.turn.message.messageId,
          turnPhase: "processing",
          error: {
            type: "ModelError",
            message: "Rate limit hit",
            attribution: { providerErrorCode: "1308", statusCode: 429 },
          },
        });
        const terminal = yield* s.take("turn.terminal");
        expect(refreshes).toBe(1);
        expect(terminal).toMatchObject({
          status: "failed",
          failure: { class: "usage_limit", quotaExhausted: true, resetAt: refreshedResetAt },
        });

        // Rejected session/send must mark promptDropped: true.
        const rejected = yield* harness({ rejectSend: true });
        const rs = yield* rejected.begin;
        yield* rs.start;
        const dropped = yield* rs.take("turn.terminal");
        expect(dropped).toMatchObject({ status: "failed", promptDropped: true });

        // Workspace environment variables (e.g. repository GitHub token) reach the ZCode process.
        const withWorkspaceEnv = yield* harness({
          policy: { environment: { GH_TOKEN: Redacted.make("ghp_repo_account") } },
        });
        yield* withWorkspaceEnv.open;
        expect(withWorkspaceEnv.spawnedEnv()).toMatchObject({
          TEST: "isolated",
          GH_TOKEN: "ghp_repo_account",
        });
      }),
    ),
);
