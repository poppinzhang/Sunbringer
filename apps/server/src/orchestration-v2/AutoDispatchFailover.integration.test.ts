import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AutoDispatchFallback,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import {
  continueAfterQuotaExhaustion,
  QUOTA_FAILOVER_CONTINUE_PROMPT,
} from "./AutoDispatchFailover.ts";
import { autoDispatchFailoverEffectId } from "./autoDispatchFailoverEffectId.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const opencodeDriver = ProviderDriverKind.make("opencode");

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const opencodeInstanceId = ProviderInstanceId.make("opencode");

const claudeOpus: ModelSelection = { instanceId: claudeInstanceId, model: "claude-opus-4-6" };
const claudeSonnet: ModelSelection = { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" };
const codexModel: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
const opencodeWorkspaceModel: ModelSelection = {
  instanceId: opencodeInstanceId,
  model: "workspace-custom-model",
};

type StartedTurn = {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
};

const makeModel = (
  slug: string,
  name: string,
  aliases?: ReadonlyArray<string>,
): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities: null,
  ...(aliases === undefined ? {} : { aliases: [...aliases] }),
});

const makeServerProvider = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly usageLimits?: ServerProvider["usageLimits"];
  readonly workspaceSnapshots?: ServerProvider["workspaceSnapshots"];
  readonly status?: ServerProvider["status"];
  readonly enabled?: boolean;
  readonly installed?: boolean;
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver,
  enabled: input.enabled ?? true,
  installed: input.installed ?? true,
  version: "1.0.0",
  status: input.status ?? "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-19T12:00:00.000Z",
  models: input.models,
  slashCommands: [],
  skills: [],
  ...(input.usageLimits === undefined ? {} : { usageLimits: input.usageLimits }),
  ...(input.workspaceSnapshots === undefined
    ? {}
    : { workspaceSnapshots: input.workspaceSnapshots }),
});

const makeAdapter = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly cwd: string;
  readonly turns: Array<StartedTurn>;
}): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: input.instanceId,
  driver: input.driver,
  getCapabilities: () => Effect.succeed(input.capabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (sessionInput) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      return {
        instanceId: input.instanceId,
        driver: input.driver,
        providerSessionId: sessionInput.providerSessionId,
        providerSession: {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: input.cwd,
          model: "test-model",
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          Effect.succeed({
            id: ProviderThreadId.make(`provider-thread:${input.instanceId}:${threadId}`),
            driver: input.driver,
            providerInstanceId: input.instanceId,
            providerSessionId: sessionInput.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: input.driver,
              nativeId: `native:${input.instanceId}:${threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) =>
          Effect.gen(function* () {
            input.turns.push({
              instanceId: input.instanceId,
              driver: input.driver,
              turn,
              events,
            });
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver: input.driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
          }),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
    }),
});

const makeProviderInstance = (input: {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly snapshotRef: Ref.Ref<ServerProvider>;
  readonly onRefreshUsage?: () => Effect.Effect<void>;
}): ProviderInstance => ({
  instanceId: input.adapter.instanceId,
  driverKind: input.adapter.driver,
  continuationIdentity: {
    driverKind: input.adapter.driver,
    continuationKey: `${input.adapter.driver}:${input.adapter.instanceId}`,
  },
  displayName: input.adapter.instanceId,
  enabled: true,
  snapshot: {
    resolveMaintenance: () => Effect.die("unused"),
    getSnapshot: Ref.get(input.snapshotRef),
    refresh: Ref.get(input.snapshotRef),
    streamChanges: Stream.empty,
    applyUsageLimits: () => Effect.void,
    ...(input.onRefreshUsage === undefined ? {} : { refreshUsage: input.onRefreshUsage }),
  },
  orchestrationAdapter: input.adapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
});

const makeHarness = Effect.fn("autoDispatchFailoverTest.makeHarness")(function* (input: {
  readonly name: string;
  readonly cwd: string;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers: ReadonlyArray<{
    readonly snapshot: ServerProvider;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly onRefreshUsage?: (ref: Ref.Ref<ServerProvider>) => Effect.Effect<void>;
  }>;
}) {
  const turns: Array<StartedTurn> = [];
  const sweeps = new Map<string, Effect.Effect<void>>();
  const adapters: Array<ProviderAdapter.ProviderAdapter["Service"]> = [];
  const instances = new Map<ProviderInstanceId, ProviderInstance>();
  const snapshotRefs = new Map<ProviderInstanceId, Ref.Ref<ServerProvider>>();

  for (const spec of input.providers) {
    const adapter = makeAdapter({
      instanceId: spec.snapshot.instanceId,
      driver: spec.snapshot.driver,
      capabilities: spec.capabilities ?? ClaudeProviderCapabilities,
      cwd: input.cwd,
      turns,
    });
    const snapshotRef = yield* Ref.make(spec.snapshot);
    snapshotRefs.set(spec.snapshot.instanceId, snapshotRef);
    adapters.push(adapter);
    instances.set(
      spec.snapshot.instanceId,
      makeProviderInstance({
        adapter,
        snapshotRef,
        ...(spec.onRefreshUsage === undefined
          ? {}
          : { onRefreshUsage: () => spec.onRefreshUsage!(snapshotRef) }),
      }),
    );
  }

  const getProviders = Effect.forEach([...snapshotRefs.values()], Ref.get);
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(adapters);
  const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders,
    refreshInstance: () => getProviders,
    refreshWorkspaceSnapshot: () => getProviders,
  });
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: input.name },
    layerAdapters,
    {
      runEffectWorker: false,
      ...(input.settings === undefined ? {} : { settings: input.settings }),
      providerInstances: {
        getInstance: (id) => Effect.succeed(instances.get(id)),
        listInstances: Effect.succeed([...instances.values()]),
      },
    },
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(ServerSettings.layerTest(input.settings)),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
      ),
    ),
  );
  const layerTest = Layer.merge(
    OrchestratorMcpService.layer.pipe(
      Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(SqlitePersistence.layerMemory),
    ),
    layerRecovery,
  ).pipe(
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(
      Layer.mergeAll(
        layerAdapters,
        layerProviderRegistry,
        ServerSettings.layerTest(input.settings),
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) => Effect.succeed(instances.get(id)),
          listInstances: Effect.succeed([...instances.values()]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedNone,
          workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "sunbringer-auto-dispatch-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

  return {
    turns,
    sweeps,
    snapshotRefs,
    layerTest,
    instances,
  };
});

const startParentAndDelegate = Effect.fn("autoDispatchFailoverTest.startParentAndDelegate")(
  function* (input: {
    readonly cwd: string;
    readonly taskPrompt: string;
    readonly childSelection: ModelSelection;
    readonly autoDispatchFallback?: OrchestrationV2AutoDispatchFallback;
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(predicate),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
    const parentThreadId = ThreadId.make("thread:failover-parent");
    const projectId = ProjectId.make("project:failover");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-parent"),
      threadId: parentThreadId,
      projectId,
      title: "Parent",
      modelSelection: claudeOpus,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const parentRunning = yield* watch(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.threadId === parentThreadId &&
        event.payload.status === "running",
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:start-parent"),
      text: "Delegate work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(parentRunning);
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

    const childRunning = yield* watch(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.threadId !== parentThreadId &&
        event.payload.status === "running",
    );
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-child"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: input.taskPrompt,
      modelSelection: input.childSelection,
      ...(input.autoDispatchFallback === undefined
        ? {}
        : { autoDispatchFallback: input.autoDispatchFallback }),
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* worker.drain();
    yield* Fiber.join(childRunning);

    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:failover"),
      requestNamespace: "provider-session:failover",
      thread: {
        threadId: parentThreadId,
        providerSessionId: "provider-session:failover",
        providerInstanceId: claudeInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    return { parentThreadId, parentRun, childThreadId, task, scope, watch };
  },
);

const failTurnWithUsageLimit = Effect.fn("autoDispatchFailoverTest.failTurnWithUsageLimit")(
  function* (input: {
    readonly started: StartedTurn;
    readonly quotaExhausted?: boolean;
    readonly resetInMinutes?: number;
    readonly partialAssistantText?: string;
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const projection = yield* orchestrator.getThreadProjection(input.started.turn.threadId);
    const providerTurn = projection.providerTurns.find(
      (candidate) => candidate.runAttemptId === input.started.turn.attemptId,
    )!;
    const failedWatch = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === input.started.turn.runId &&
          event.payload.status === "failed",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
    if (input.partialAssistantText !== undefined) {
      events.push({
        type: "turn_item.updated",
        driver: input.started.driver,
        turnItem: {
          id: TurnItemId.make(`item:partial:${input.started.turn.runId}`),
          threadId: input.started.turn.threadId,
          runId: input.started.turn.runId,
          nodeId: input.started.turn.rootNodeId,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make(`message:partial:${input.started.turn.runId}`),
          text: input.partialAssistantText,
          streaming: false,
        },
      });
    }
    events.push(
      {
        type: "provider_turn.updated",
        driver: input.started.driver,
        providerTurn: { ...providerTurn, status: "failed", completedAt: now },
      },
      {
        type: "turn.terminal",
        driver: input.started.driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: input.started.turn.runOrdinal,
        failureItemOrdinal: 2,
        status: "failed",
        failure: {
          class: "usage_limit",
          ...(input.quotaExhausted === undefined ? {} : { quotaExhausted: input.quotaExhausted }),
          message: "Usage limit reached.",
          code: null,
          retryable: null,
          resetAt: DateTime.formatIso(DateTime.add(now, { minutes: input.resetInMinutes ?? 1 })),
        },
        threadDisposition: "reusable",
      },
    );
    yield* Effect.forEach(events, (event) => Queue.offer(input.started.events, event), {
      discard: true,
    });
    yield* Fiber.join(failedWatch);
  },
);

const completeTurn = Effect.fn("autoDispatchFailoverTest.completeTurn")(function* (input: {
  readonly started: StartedTurn;
  readonly assistantText: string;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  const projection = yield* orchestrator.getThreadProjection(input.started.turn.threadId);
  const providerTurn = projection.providerTurns.find(
    (candidate) => candidate.runAttemptId === input.started.turn.attemptId,
  )!;
  const completedWatch = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === input.started.turn.runId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );
  yield* Effect.forEach(
    [
      {
        type: "turn_item.updated",
        driver: input.started.driver,
        turnItem: {
          id: TurnItemId.make(`item:final:${input.started.turn.runId}`),
          threadId: input.started.turn.threadId,
          runId: input.started.turn.runId,
          nodeId: input.started.turn.rootNodeId,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make(`message:final:${input.started.turn.runId}`),
          text: input.assistantText,
          streaming: false,
        },
      },
      {
        type: "provider_turn.updated",
        driver: input.started.driver,
        providerTurn: { ...providerTurn, status: "completed", completedAt: now },
      },
      {
        type: "turn.terminal",
        driver: input.started.driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: input.started.turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    (event) => Queue.offer(input.started.events, event),
    { discard: true },
  );
  yield* Fiber.join(completedWatch);
});

it.effect(
  "fails over in order on confirmed quota exhaustion, skips below-threshold/duplicates, uses workspace catalog, and settles parent once",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("auto-dispatch-failover-ordered");
      const nowIso = "2026-10-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(nowIso));
      const futureResetIso = "2026-10-19T13:00:00.000Z";

      const harness = yield* makeHarness({
        name: "failover-ordered",
        cwd,
        providers: [
          {
            snapshot: makeServerProvider({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              models: [makeModel("claude-opus-4-6", "Opus", ["opus"])],
            }),
          },
          {
            snapshot: makeServerProvider({
              instanceId: codexInstanceId,
              driver: codexDriver,
              models: [makeModel("gpt-5.4", "GPT-5.4")],
              // 90% used -> 10% remaining, below minRemainingPercent (15%) -> must skip.
              usageLimits: {
                checkedAt: nowIso,
                windows: [
                  {
                    id: "5h",
                    kind: "session",
                    label: "5h",
                    usedPercent: 90,
                    resetsAt: futureResetIso,
                  },
                ],
              },
            }),
            capabilities: CodexProviderCapabilities,
          },
          {
            snapshot: makeServerProvider({
              instanceId: opencodeInstanceId,
              driver: opencodeDriver,
              // Base catalog does not list workspace-custom-model; only workspaceSnapshots does.
              models: [makeModel("opencode-base", "Base")],
              workspaceSnapshots: [
                {
                  cwd,
                  checkedAt: nowIso,
                  models: [makeModel("workspace-custom-model", "Workspace Custom")],
                  slashCommands: [],
                  skills: [],
                },
              ],
            }),
            capabilities: CodexProviderCapabilities,
          },
        ],
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => harness.sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );

        const { parentThreadId, childThreadId, task, scope, watch } = yield* startParentAndDelegate(
          {
            cwd,
            taskPrompt: "Implement feature cleanly",
            childSelection: claudeOpus,
            autoDispatchFallback: {
              remaining: [
                codexModel,
                { instanceId: claudeInstanceId, model: "opus" }, // alias duplicate of exhausted claude-opus-4-6
                opencodeWorkspaceModel,
              ],
              minRemainingPercent: 15,
            },
          },
        );

        const firstChildTurn = harness.turns.find(
          (entry) => entry.turn.threadId === childThreadId,
        )!;
        yield* failTurnWithUsageLimit({
          started: firstChildTurn,
          quotaExhausted: true,
        });

        // Before failover effect drains: effect is pending, parent task is NOT settled, recovery does not arm.
        const pendingEffect = yield* outbox.get(
          autoDispatchFailoverEffectId(firstChildTurn.turn.runId),
        );
        assert.equal(Option.getOrUndefined(pendingEffect)?.status, "pending");

        const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(parentBefore.subagents[0]!.status, "running");
        assert.isNull(parentBefore.subagents[0]!.result);
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId));

        const midStatus = yield* service.taskStatus(scope, task.id);
        assert.equal(midStatus.status, "running");
        assert.equal(midStatus.workState, "working");

        // Drain failover -> skips codex (10% < 15%) and claude/opus (alias duplicate), starts opencode workspace model.
        const secondRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* worker.drain();
        yield* Fiber.join(secondRunning);

        // Concurrent usage-limit sweep must not interfere with the intermediate failed run.
        yield* sweep;

        const childAfterFailover = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(childAfterFailover.runs.length, 2);
        const run2 = childAfterFailover.runs[1]!;
        assert.equal(run2.providerInstanceId, opencodeInstanceId);
        assert.equal(run2.modelSelection.model, "workspace-custom-model");
        assert.equal(run2.quotaFailoverOfRunId, firstChildTurn.turn.runId);
        assert.isTrue(run2.freshContext);
        assert.deepEqual(run2.autoDispatchFallback, { remaining: [], minRemainingPercent: 15 });
        assert.equal(childAfterFailover.thread.worktreePath, cwd);

        const secondChildTurn = harness.turns.find((entry) => entry.turn.runId === run2.id)!;
        assert.equal(secondChildTurn.turn.message.text, "Implement feature cleanly");

        // Still only 1 subagent task on parent (no follow-up task created).
        assert.equal((yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length, 1);

        // Complete candidate 2 -> parent settles once with candidate 2's modelSelection and result.
        const parentSettled = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === task.id &&
            event.payload.status === "completed",
        );
        yield* completeTurn({ started: secondChildTurn, assistantText: "Feature done" });
        yield* Fiber.join(parentSettled);
        yield* worker.drain();

        const parentFinal = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(parentFinal.subagents.length, 1);
        const settledTask = parentFinal.subagents[0]!;
        assert.equal(settledTask.status, "completed");
        assert.equal(settledTask.providerInstanceId, opencodeInstanceId);
        assert.equal(settledTask.model, "workspace-custom-model");
        assert.equal(settledTask.result, "Feature done");
        assert.equal(settledTask.childThreadId, childThreadId);
      }).pipe(Effect.provide(harness.layerTest));
    }),
);

it.effect("strips duplicate remaining candidates when failing over", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("auto-dispatch-failover-dedupe");
    const nowIso = "2026-10-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(nowIso));

    const harness = yield* makeHarness({
      name: "failover-dedupe",
      cwd,
      providers: [
        {
          snapshot: makeServerProvider({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            models: [makeModel("claude-opus-4-6", "Opus")],
          }),
        },
        {
          snapshot: makeServerProvider({
            instanceId: codexInstanceId,
            driver: codexDriver,
            models: [makeModel("gpt-5.4", "GPT-5.4", ["gpt-5.4-alias"])],
          }),
          capabilities: CodexProviderCapabilities,
        },
      ],
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { childThreadId, watch } = yield* startParentAndDelegate({
        cwd,
        taskPrompt: "Avoid duplicate fallback entries",
        childSelection: claudeOpus,
        autoDispatchFallback: {
          remaining: [
            codexModel,
            { instanceId: codexInstanceId, model: "gpt-5.4-alias" },
            codexModel,
          ],
          minRemainingPercent: 10,
        },
      });

      const firstChildTurn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const secondRunning = yield* watch(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === childThreadId &&
          event.payload.status === "running",
      );
      yield* failTurnWithUsageLimit({ started: firstChildTurn, quotaExhausted: true });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);

      const run2 = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;
      assert.deepEqual(run2.autoDispatchFallback, { remaining: [], minRemainingPercent: 10 });
    }).pipe(Effect.provide(harness.layerTest));
  }),
);

it.effect.each([
  { allowCredits: true, liveSetting: true, hasCredits: true, next: codexInstanceId },
  { allowCredits: true, liveSetting: true, hasCredits: false, next: opencodeInstanceId },
  { allowCredits: true, liveSetting: false, hasCredits: true, next: opencodeInstanceId },
  { allowCredits: undefined, liveSetting: true, hasCredits: true, next: opencodeInstanceId },
])(
  "fails over to a spent agent's credits only when allowed, live-enabled, and spendable: $allowCredits, $liveSetting, $hasCredits",
  ({ allowCredits, liveSetting, hasCredits, next }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("auto-dispatch-failover-credits");
      const nowIso = "2026-10-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(nowIso));
      const opencodeModel: ModelSelection = {
        instanceId: opencodeInstanceId,
        model: "opencode-base",
      };
      const harness = yield* makeHarness({
        name: "failover-credits",
        cwd,
        settings: { autoDispatchAllowCredits: liveSetting },
        providers: [
          {
            snapshot: makeServerProvider({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              models: [makeModel("claude-opus-4-6", "Opus")],
            }),
          },
          {
            snapshot: makeServerProvider({
              instanceId: codexInstanceId,
              driver: codexDriver,
              models: [makeModel("gpt-5.4", "GPT-5.4")],
              usageLimits: {
                checkedAt: nowIso,
                windows: [
                  {
                    id: "5h",
                    kind: "session",
                    label: "5h",
                    usedPercent: 100,
                    resetsAt: "2026-10-19T13:00:00.000Z",
                  },
                ],
                credits: { hasCredits, balance: 40 },
              },
            }),
            capabilities: CodexProviderCapabilities,
          },
          {
            snapshot: makeServerProvider({
              instanceId: opencodeInstanceId,
              driver: opencodeDriver,
              models: [makeModel("opencode-base", "Base")],
            }),
            capabilities: CodexProviderCapabilities,
          },
        ],
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const setting = allowCredits === undefined ? {} : { allowCredits };
        const { childThreadId, watch } = yield* startParentAndDelegate({
          cwd,
          taskPrompt: "Continue on credits",
          childSelection: claudeOpus,
          autoDispatchFallback: {
            remaining: [codexModel, opencodeModel],
            minRemainingPercent: 10,
            ...setting,
          },
        });
        const secondRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* failTurnWithUsageLimit({
          started: harness.turns.find((entry) => entry.turn.threadId === childThreadId)!,
          quotaExhausted: true,
        });
        yield* worker.drain();
        yield* Fiber.join(secondRunning);

        const run2 = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;
        const effectiveSetting = allowCredits === true && liveSetting ? { allowCredits: true } : {};
        assert.equal(run2.providerInstanceId, next);
        assert.deepEqual(run2.autoDispatchFallback, {
          remaining: next === codexInstanceId ? [opencodeModel] : [],
          minRemainingPercent: 10,
          ...effectiveSetting,
        });
      }).pipe(Effect.provide(harness.layerTest));
    }),
);

it.effect("does not fail over on a transient rate limit without confirmed quota exhaustion", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("auto-dispatch-failover-transient");
    const nowIso = "2026-10-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(nowIso));

    const harness = yield* makeHarness({
      name: "failover-transient",
      cwd,
      providers: [
        {
          snapshot: makeServerProvider({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            models: [makeModel("claude-opus-4-6", "Opus")],
            // Only 40% used: authoritative snapshot confirms this is NOT quota exhaustion.
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5h",
                  usedPercent: 40,
                  resetsAt: "2026-10-19T13:00:00.000Z",
                },
              ],
            },
          }),
        },
        {
          snapshot: makeServerProvider({
            instanceId: codexInstanceId,
            driver: codexDriver,
            models: [makeModel("gpt-5.4", "GPT-5.4")],
          }),
          capabilities: CodexProviderCapabilities,
        },
      ],
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { parentThreadId, childThreadId, task, watch } = yield* startParentAndDelegate({
        cwd,
        taskPrompt: "Analyze logs",
        childSelection: claudeOpus,
        autoDispatchFallback: {
          remaining: [codexModel],
          minRemainingPercent: 10,
        },
      });

      const firstChildTurn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const parentFailed = yield* watch(
        (event) =>
          event.type === "subagent.updated" &&
          event.threadId === parentThreadId &&
          event.payload.id === task.id &&
          event.payload.status === "failed",
      );
      // quotaExhausted omitted (transient 429 / rate limit).
      yield* failTurnWithUsageLimit({ started: firstChildTurn });
      yield* worker.drain();
      yield* Fiber.join(parentFailed);

      // Candidate 2 never started, parent settled failed on candidate 1.
      const childProjection = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(childProjection.runs.length, 1);
      assert.equal(
        harness.turns.filter((entry) => entry.turn.threadId === childThreadId).length,
        1,
      );
      const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(settled.status, "failed");
      assert.equal(settled.providerInstanceId, claudeInstanceId);
    }).pipe(Effect.provide(harness.layerTest));
  }),
);

it.effect("confirms quota exhaustion via refreshUsage snapshot fallback and fails over", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("auto-dispatch-failover-refresh-usage");
    const nowIso = "2026-10-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(nowIso));

    const harness = yield* makeHarness({
      name: "failover-refresh-usage",
      cwd,
      providers: [
        {
          snapshot: makeServerProvider({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            models: [makeModel("claude-opus-4-6", "Opus")],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5h",
                  usedPercent: 80,
                  resetsAt: "2026-10-19T13:00:00.000Z",
                },
              ],
            },
          }),
          onRefreshUsage: (ref) =>
            Ref.update(ref, (current) => ({
              ...current,
              usageLimits: {
                checkedAt: nowIso,
                windows: [
                  {
                    id: "five_hour",
                    kind: "session" as const,
                    label: "5h",
                    usedPercent: 100,
                    resetsAt: "2026-10-19T13:00:00.000Z",
                  },
                ],
              },
            })),
        },
        {
          snapshot: makeServerProvider({
            instanceId: codexInstanceId,
            driver: codexDriver,
            models: [makeModel("gpt-5.4", "GPT-5.4")],
          }),
          capabilities: CodexProviderCapabilities,
        },
      ],
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { childThreadId, watch } = yield* startParentAndDelegate({
        cwd,
        taskPrompt: "Check quota snapshot refresh",
        childSelection: claudeOpus,
        autoDispatchFallback: {
          remaining: [codexModel],
          minRemainingPercent: 10,
        },
      });

      const firstChildTurn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const secondRunning = yield* watch(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === childThreadId &&
          event.payload.status === "running",
      );
      // Failure does not assert quotaExhausted, so failover refreshes usage snapshot and sees 100%.
      yield* failTurnWithUsageLimit({ started: firstChildTurn });
      yield* worker.drain();
      yield* Fiber.join(secondRunning);

      const childProjection = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(childProjection.runs.length, 2);
      assert.equal(childProjection.runs[1]!.providerInstanceId, codexInstanceId);
    }).pipe(Effect.provide(harness.layerTest));
  }),
);

it.effect(
  "preserves context on partial progress across both cross-provider handoff and same-provider model switch",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("auto-dispatch-failover-context");
      const nowIso = "2026-10-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(nowIso));

      const harness = yield* makeHarness({
        name: "failover-context",
        cwd,
        providers: [
          {
            snapshot: makeServerProvider({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              models: [
                makeModel("claude-opus-4-6", "Opus"),
                makeModel("claude-sonnet-4-6", "Sonnet"),
              ],
            }),
          },
          {
            snapshot: makeServerProvider({
              instanceId: codexInstanceId,
              driver: codexDriver,
              models: [makeModel("gpt-5.4", "GPT-5.4")],
            }),
            capabilities: CodexProviderCapabilities,
          },
        ],
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { childThreadId, watch } = yield* startParentAndDelegate({
          cwd,
          taskPrompt: "Refactor module A and update tests",
          childSelection: claudeOpus,
          autoDispatchFallback: {
            remaining: [claudeSonnet, codexModel],
            minRemainingPercent: 10,
          },
        });

        // Step 1: Opus makes partial progress, then exhausts quota -> same-provider switch to Sonnet.
        const run1Turn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const run2Running = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* failTurnWithUsageLimit({
          started: run1Turn,
          quotaExhausted: true,
          partialAssistantText: "Updated module A; starting tests now.",
        });
        yield* worker.drain();
        yield* Fiber.join(run2Running);

        const afterSameProvider = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(afterSameProvider.runs.length, 2);
        const run2 = afterSameProvider.runs[1]!;
        assert.equal(run2.providerInstanceId, claudeInstanceId);
        assert.equal(run2.modelSelection.model, "claude-sonnet-4-6");
        assert.isUndefined(run2.freshContext);
        // Same-provider switch reuses the native provider thread (no context handoff).
        assert.equal(run2.providerThreadId, afterSameProvider.runs[0]!.providerThreadId);
        assert.isNull(run2.contextHandoffId);
        const run2Turn = harness.turns.find((entry) => entry.turn.runId === run2.id)!;
        assert.equal(run2Turn.turn.message.text, QUOTA_FAILOVER_CONTINUE_PROMPT);

        // Step 2: Sonnet also exhausts quota -> cross-provider switch to Codex with ContextHandoffService.
        const run3Running = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* failTurnWithUsageLimit({
          started: run2Turn,
          quotaExhausted: true,
        });
        yield* worker.drain();
        yield* Fiber.join(run3Running);

        const afterCrossProvider = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(afterCrossProvider.runs.length, 3);
        const run3 = afterCrossProvider.runs[2]!;
        assert.equal(run3.providerInstanceId, codexInstanceId);
        assert.equal(run3.modelSelection.model, "gpt-5.4");
        assert.isUndefined(run3.freshContext);
        assert.isNotNull(run3.contextHandoffId);
        assert.notEqual(run3.providerThreadId, run2.providerThreadId);
        const run3Turn = harness.turns.find((entry) => entry.turn.runId === run3.id)!;
        assert.include(run3Turn.turn.message.text, QUOTA_FAILOVER_CONTINUE_PROMPT);
        assert.include(run3Turn.turn.message.text, "Updated module A; starting tests now.");
      }).pipe(Effect.provide(harness.layerTest));
    }),
);

it.effect(
  "suppresses reset auto-resume on exhausted final candidate, and isolates a later sunbringer_thread_send follow-up task",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("auto-dispatch-failover-isolation");
      const nowIso = "2026-10-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(nowIso));

      const harness = yield* makeHarness({
        name: "failover-isolation",
        cwd,
        providers: [
          {
            snapshot: makeServerProvider({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              models: [makeModel("claude-opus-4-6", "Opus")],
            }),
          },
          {
            snapshot: makeServerProvider({
              instanceId: codexInstanceId,
              driver: codexDriver,
              models: [makeModel("gpt-5.4", "GPT-5.4")],
            }),
            capabilities: CodexProviderCapabilities,
          },
        ],
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => harness.sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );

        const { parentThreadId, childThreadId, task, scope, watch } = yield* startParentAndDelegate(
          {
            cwd,
            taskPrompt: "Exhaust all candidates",
            childSelection: claudeOpus,
            autoDispatchFallback: {
              remaining: [codexModel],
              minRemainingPercent: 10,
            },
          },
        );

        // Candidate 1 fails -> fails over to candidate 2 (final candidate, remaining: []).
        const run1Turn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const run2Running = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* failTurnWithUsageLimit({
          started: run1Turn,
          quotaExhausted: true,
          resetInMinutes: 1,
        });
        yield* worker.drain();
        yield* Fiber.join(run2Running);

        // Candidate 2 (final) fails with quota exhaustion and future resetAt -> parent settles failed.
        const run2Turn = harness.turns.find(
          (entry) =>
            entry.turn.threadId === childThreadId && entry.turn.runId !== run1Turn.turn.runId,
        )!;
        const parentFailed = yield* watch(
          (event) =>
            event.type === "subagent.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === task.id &&
            event.payload.status === "failed",
        );
        yield* failTurnWithUsageLimit({
          started: run2Turn,
          quotaExhausted: true,
          resetInMinutes: 1,
        });
        yield* worker.drain();
        yield* Fiber.join(parentFailed);

        // UsageLimitRecoveryWorker must NOT arm or resume the exhausted final candidate.
        yield* sweep;
        yield* TestClock.adjust("2 minutes");
        yield* sweep;
        assert.equal((yield* orchestrator.getThreadProjection(childThreadId)).runs.length, 2);

        // Fresh MCP sunbringer_thread_send creates a NEW delegated task without inheriting autoDispatchFallback.
        const run3Running = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* service.sendToThread(scope, {
          threadId: childThreadId,
          message: "Follow-up task via sunbringer_thread_send",
          clientRequestId: "send-followup-1",
        });
        yield* worker.drain();
        yield* Fiber.join(run3Running);

        const afterSend = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(afterSend.runs.length, 3);
        const run3 = afterSend.runs[2]!;
        assert.isUndefined(run3.autoDispatchFallback);
        assert.isDefined(run3.delegatedTaskId);
        assert.notEqual(run3.delegatedTaskId, task.id);

        // Ordinary usage-limit auto-resume MUST work on run3 (not suppressed by task 1's exhausted fallback).
        const run3Turn = harness.turns.find((entry) => entry.turn.runId === run3.id)!;
        yield* failTurnWithUsageLimit({
          started: run3Turn,
          quotaExhausted: true,
          resetInMinutes: 1,
        });
        yield* worker.drain();
        yield* sweep;

        const run4Running = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "running",
        );
        yield* TestClock.adjust("2 minutes");
        yield* sweep;
        yield* Fiber.join(run4Running);

        const afterResume = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(afterResume.runs.length, 4);
        assert.equal(afterResume.runs[3]!.usageLimitContinuationOfRunId, run3.id);
      }).pipe(Effect.provide(harness.layerTest));
    }),
);

it.effect(
  "cancels pending failover and settles parent interrupted on task_cancel without starting next candidate",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("auto-dispatch-failover-cancel");
      const nowIso = "2026-10-19T12:00:00.000Z";
      yield* TestClock.setTime(Date.parse(nowIso));

      const harness = yield* makeHarness({
        name: "failover-cancel",
        cwd,
        providers: [
          {
            snapshot: makeServerProvider({
              instanceId: claudeInstanceId,
              driver: claudeDriver,
              models: [makeModel("claude-opus-4-6", "Opus")],
            }),
          },
          {
            snapshot: makeServerProvider({
              instanceId: codexInstanceId,
              driver: codexDriver,
              models: [makeModel("gpt-5.4", "GPT-5.4")],
            }),
            capabilities: CodexProviderCapabilities,
          },
        ],
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;

        const { parentThreadId, childThreadId, task, scope } = yield* startParentAndDelegate({
          cwd,
          taskPrompt: "Cancel during failover window",
          childSelection: claudeOpus,
          autoDispatchFallback: {
            remaining: [codexModel],
            minRemainingPercent: 10,
          },
        });

        const run1Turn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
        yield* failTurnWithUsageLimit({ started: run1Turn, quotaExhausted: true });

        // Cancel while effect:auto-dispatch-failover is still pending.
        const cancelled = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-pending-failover",
        });
        yield* worker.drain();

        assert.equal(cancelled.status, "cancel_requested");
        const effect = yield* outbox.get(autoDispatchFailoverEffectId(run1Turn.turn.runId));
        assert.equal(Option.getOrUndefined(effect)?.status, "cancelled");

        // Candidate 2 never started, and parent task settled as cancelled without a completion wake.
        const childProjection = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(childProjection.runs.length, 1);
        const settledTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        assert.equal(settledTask.status, "failed");
        assert.equal(settledTask.cancelledRunId, run1Turn.turn.runId);
        assert.equal(settledTask.completionDelivery?.state, "disposed");
      }).pipe(Effect.provide(harness.layerTest));
    }),
);

it.effect("survives process-loss outbox reconciliation and executes failover idempotently", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("auto-dispatch-failover-restart");
    const nowIso = "2026-10-19T12:00:00.000Z";
    yield* TestClock.setTime(Date.parse(nowIso));

    const harness = yield* makeHarness({
      name: "failover-restart",
      cwd,
      providers: [
        {
          snapshot: makeServerProvider({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            models: [makeModel("claude-opus-4-6", "Opus")],
          }),
        },
        {
          snapshot: makeServerProvider({
            instanceId: codexInstanceId,
            driver: codexDriver,
            models: [makeModel("gpt-5.4", "GPT-5.4")],
          }),
          capabilities: CodexProviderCapabilities,
        },
      ],
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

      const { parentThreadId, childThreadId, watch } = yield* startParentAndDelegate({
        cwd,
        taskPrompt: "Survive restart before failover runs",
        childSelection: claudeOpus,
        autoDispatchFallback: {
          remaining: [codexModel],
          minRemainingPercent: 10,
        },
      });

      const run1Turn = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;
      yield* failTurnWithUsageLimit({ started: run1Turn, quotaExhausted: true });

      // Simulate server crash/restart while failover effect was queued/running.
      const effectId = autoDispatchFailoverEffectId(run1Turn.turn.runId);
      yield* outbox.reconcileAfterProcessLoss;
      yield* orchestrator.recoverDelegatedTasks;

      // Effect stays replay-safe pending, and parent is NOT prematurely settled.
      const afterRestart = yield* outbox.get(effectId);
      assert.equal(Option.getOrUndefined(afterRestart)?.status, "pending");
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.status,
        "running",
      );

      // Draining advances once to candidate 2.
      const run2Running = yield* watch(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === childThreadId &&
          event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(run2Running);

      // Replaying failover execution directly is an idempotent no-op.
      yield* continueAfterQuotaExhaustion({
        threadId: childThreadId,
        sourceRunId: run1Turn.turn.runId,
      });
      yield* worker.drain();

      const childProjection = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(childProjection.runs.length, 2);
      assert.equal(childProjection.runs[1]!.providerInstanceId, codexInstanceId);
    }).pipe(Effect.provide(harness.layerTest));
  }),
);
