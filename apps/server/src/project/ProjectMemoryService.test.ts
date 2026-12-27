import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";
import * as ProjectMemoryStore from "./ProjectMemoryStore.ts";

const envId = EnvironmentId.make("env-memory-test");
const codexInstance = ProviderInstanceId.make("codex");
const defaultModel = { instanceId: codexInstance, model: "gpt-5.4" };

interface HarnessOptions {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly generateProjectMemoryEntry: TextGeneration.TextGeneration["Service"]["generateProjectMemoryEntry"];
  readonly onUpsert?: (
    input: ProjectMemoryStore.UpsertProjectMemoryThreadEntryInput,
  ) => Effect.Effect<void>;
  readonly afterThreadRead?: (threadId: ThreadId) => Effect.Effect<void>;
}

const makeHarness = (options: HarnessOptions) => {
  const db = SqlitePersistence.layerMemory;
  const memoryStoreLayer =
    options.onUpsert === undefined
      ? ProjectMemoryStore.layer
      : Layer.effect(
          ProjectMemoryStore.ProjectMemoryStore,
          Effect.map(ProjectMemoryStore.ProjectMemoryStore, (real) =>
            ProjectMemoryStore.ProjectMemoryStore.of({
              ...real,
              upsertThreadEntry: (input) =>
                real.upsertThreadEntry(input).pipe(Effect.tap(() => options.onUpsert!(input))),
            }),
          ),
        ).pipe(Layer.provide(ProjectMemoryStore.layer));
  const afterRead = options.afterThreadRead;
  const projections =
    afterRead === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...real,
              getThreadShell: (id) => real.getThreadShell(id).pipe(Effect.tap(() => afterRead(id))),
              getThreadRecords: (id, fields, filter) =>
                real.getThreadRecords(id, fields, filter).pipe(Effect.tap(() => afterRead(id))),
            }),
          ),
        ).pipe(Layer.provide(ProjectionStore.layer));
  const stores = Layer.mergeAll(
    EventStore.layer,
    projections,
    ProjectStore.layer,
    memoryStoreLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(db, NodeCrypto.layer)));
  const sink = EventSink.layer.pipe(Layer.provideMerge(stores));
  const textGenerationLayer = Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      ...TextGenerationOperations.fromRunner("TestTextGeneration", (request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `Unexpected text generation operation: ${request.operation}`,
          }),
        ),
      ),
      generateProjectMemoryEntry: options.generateProjectMemoryEntry,
    }),
  );
  const baseDeps = Layer.mergeAll(
    sink,
    NodeServices.layer,
    ServerSettings.layerTest(options.settings),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(envId),
    }),
    textGenerationLayer,
  );
  return ProjectMemoryService.layer.pipe(Layer.provideMerge(baseDeps));
};

const seedProject = Effect.fn("test.seedProject")(function* (input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot?: string;
}) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(input.id);
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`evt:project:${input.id}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot ?? `/workspace/${input.id}`,
      defaultModelSelection: defaultModel,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
  return projectId;
});

const seedThread = Effect.fn("test.seedThread")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly archivedAt?: string | null;
  readonly sideChat?: boolean;
  readonly subagentParent?: ThreadId;
  readonly delegatedFromParent?: ThreadId;
  readonly linkOrigin?: OrchestrationV2AppThread["linkOrigin"];
  readonly historyOrigin?: OrchestrationV2AppThread["historyOrigin"];
  readonly turns: ReadonlyArray<{
    readonly runId: string;
    readonly status?: OrchestrationV2RunStatus;
    readonly runless?: boolean;
    readonly userText: string;
    readonly assistantText?: string;
  }>;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(input.threadId);
  const createdAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  const updatedAt = DateTime.makeUnsafe(input.updatedAt);
  const events: Array<Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"][number]> =
    [
      {
        id: EventId.make(`evt:thread:${input.threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: {
          id: threadId,
          projectId: input.projectId,
          title: input.title,
          providerInstanceId: codexInstance,
          modelSelection: defaultModel,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          linkOrigin: input.linkOrigin,
          historyOrigin: input.historyOrigin,
          ...(input.delegatedFromParent === undefined
            ? {}
            : {
                delegatedFrom: {
                  environmentId: envId,
                  threadId: input.delegatedFromParent,
                  title: "Parent thread",
                },
              }),
          lineage: {
            parentThreadId: input.subagentParent ?? null,
            relationshipToParent: input.subagentParent ? "subagent" : null,
            rootThreadId: input.subagentParent ?? threadId,
            ...(input.sideChat ? { sideChat: true } : {}),
          },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt,
          updatedAt,
          archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ];

  for (const [index, turn] of input.turns.entries()) {
    const runId = RunId.make(turn.runId);
    const userMessageId = MessageId.make(`msg:user:${turn.runId}`);
    const assistantMessageId = MessageId.make(`msg:assistant:${turn.runId}`);
    events.push(
      {
        id: EventId.make(`evt:msg:user:${turn.runId}`),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: updatedAt,
        payload: {
          id: userMessageId,
          threadId,
          runId: turn.runless ? null : runId,
          nodeId: null,
          role: "user",
          text: turn.userText,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: updatedAt,
          updatedAt,
        },
      },
      {
        id: EventId.make(`evt:run:${turn.runId}`),
        type: "run.created",
        threadId,
        runId,
        occurredAt: updatedAt,
        payload: {
          id: runId,
          threadId,
          ordinal: index + 1,
          providerInstanceId: codexInstance,
          modelSelection: defaultModel,
          providerThreadId: null,
          userMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: turn.status ?? "completed",
          requestedAt: updatedAt,
          startedAt: updatedAt,
          completedAt: updatedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    );
    if (turn.assistantText !== undefined) {
      events.push({
        id: EventId.make(`evt:msg:assistant:${turn.runId}`),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: updatedAt,
        payload: {
          id: assistantMessageId,
          threadId,
          runId: turn.runless ? null : runId,
          nodeId: null,
          role: "assistant",
          text: turn.assistantText,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: updatedAt,
          updatedAt,
        },
      });
    }
  }

  yield* sink.write({ events });
  return threadId;
});

const summaryFor = (title: string) => ({
  skip: false,
  title,
  task: "Task",
  problem: "Problem",
  solution: "Solution",
  postmortem: null,
});

const seedWork = (projectId: ProjectId, name: string, second = false) =>
  seedThread({
    projectId,
    threadId: name,
    title: name,
    updatedAt: "2026-12-04T09:00:00.000Z",
    turns: [
      { runId: `run-${name}`, userText: "Implement it", assistantText: "Done" },
      ...(second
        ? [
            {
              runId: `second-${name}`,
              status: "running" as const,
              userText: "Fix it",
              assistantText: "Fixed",
            },
          ]
        : []),
    ],
  });

const changeLastRun = Effect.fn("test.changeLastRun")(function* (
  threadId: ThreadId,
  status: OrchestrationV2RunStatus,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`evt:${run.id}:${status}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z"),
        payload: { ...run, status },
      },
    ],
  });
  return run.id;
});

const changeThread = Effect.fn("test.changeThread")(function* (
  threadId: ThreadId,
  change: Partial<Pick<OrchestrationV2AppThread, "projectId" | "deletedAt" | "linkOrigin">>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread } = yield* projections.getThreadRecords(threadId, []);
  yield* sink.write({
    events: [
      {
        id: EventId.make(`evt:change:${threadId}`),
        type: change.deletedAt ? "thread.deleted" : "thread.metadata-updated",
        threadId,
        occurredAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z"),
        payload: { ...thread, ...change },
      },
    ],
  });
});

const fencedOrigin = { sessionId: "peer", label: "Peer", access: "approval-required" } as const;

it.effect(
  "only summarizes completed runs, retaining runless imported history and completed user messages",
  () => {
    const calls: Array<TextGeneration.ProjectMemoryEntryGenerationInput> = [];
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      generateProjectMemoryEntry: (input) => {
        calls.push(input);
        return Effect.succeed(summaryFor(input.threadTitle));
      },
    });
    return Effect.gen(function* () {
      const service = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = yield* seedProject({ id: "transcript", title: "Transcript" });
      for (const historyOrigin of ["native", "v1_import"] as const) {
        const threadId = yield* seedThread({
          projectId,
          threadId: historyOrigin,
          title: historyOrigin,
          historyOrigin,
          updatedAt: "2026-12-03T01:00:00.000Z",
          turns: [
            { runId: `${historyOrigin}-first`, userText: "Keep this", assistantText: "Done" },
            {
              runId: `${historyOrigin}-runless`,
              runless: true,
              userText: "Keep this too",
              assistantText: "Legacy answer",
            },
            ...(["failed", "rolled_back", "interrupted", "queued", "running"] as const).map(
              (status) => ({
                runId: `${historyOrigin}-${status}`,
                status,
                userText: `Ignore ${status}`,
                assistantText: `Partial ${status}`,
              }),
            ),
          ],
        });
        yield* service.syncThread({ threadId });
        const call = calls.at(-1)!;
        assert.strictEqual(call.userTurnCount, 2);
        assert.include(call.conversation, "Keep this too");
        assert.include(call.conversation, "Done");
        assert.notInclude(call.conversation, "Ignore");
        assert.notInclude(call.conversation, "Partial");
        assert.strictEqual(
          call.conversation.includes("Legacy answer"),
          historyOrigin === "v1_import",
        );
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "disabling memory while a sync holds the lock stops queued generation and the backfill",
  () => {
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const queued = Deferred.makeUnsafe<void>();
    const generated: string[] = [];
    const reads = new Set<ThreadId>();
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      afterThreadRead: (id) =>
        Effect.gen(function* () {
          reads.add(id);
          if (id === "a-queued") yield* Deferred.succeed(queued, undefined);
        }),
      generateProjectMemoryEntry: (input) =>
        Effect.gen(function* () {
          generated.push(input.threadTitle);
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return summaryFor(input.threadTitle);
        }),
    });
    return Effect.gen(function* () {
      const service = yield* ProjectMemoryService.ProjectMemoryService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = yield* seedProject({ id: "locking", title: "Locking" });
      const threadId = yield* seedWork(projectId, "holder");
      yield* seedWork(projectId, "a-queued");
      const remaining = yield* seedWork(projectId, "b-remaining");
      const holder = yield* service.syncThread({ threadId }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const backfill = yield* service
        .buildHistoricalMemory({ projectId })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(queued);
      yield* settings.updateSettings({ projectMemoryEnabled: false });
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(holder), { status: "disabled" });
      yield* Fiber.join(backfill);
      assert.deepStrictEqual(generated, ["holder"]);
      assert.isFalse(reads.has(remaining));
      const memory = yield* service.readMemory({ projectId });
      assert.isNull(memory.lastBackfillAt);
      assert.strictEqual(memory.entryCount, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "a slow backfill cannot replace an automatic two-run update with its older one-run snapshot",
  () => {
    const started = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const committed = Deferred.makeUnsafe<void>();
    const counts: number[] = [];
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      afterThreadRead: () =>
        Effect.gen(function* () {
          if (yield* Deferred.succeed(started, undefined)) yield* Deferred.await(resume);
        }),
      onUpsert: () => Deferred.succeed(committed, undefined).pipe(Effect.asVoid),
      generateProjectMemoryEntry: (input) => {
        counts.push(input.userTurnCount);
        return Effect.succeed(summaryFor(input.threadTitle));
      },
    });
    return Effect.gen(function* () {
      const service = yield* ProjectMemoryService.ProjectMemoryService;
      const store = yield* ProjectMemoryStore.ProjectMemoryStore;
      const projectId = yield* seedProject({ id: "overlap", title: "Overlap" });
      const threadId = yield* seedWork(projectId, "thread-overlap", true);
      const backfill = yield* service.buildHistoricalMemory({ projectId }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const runId = yield* changeLastRun(threadId, "completed");
      yield* service.scheduleAfterRunCompleted({ projectId, threadId, runId });
      yield* Deferred.await(committed);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(backfill);
      const stored = Option.getOrThrow(yield* store.getEntry(projectId, threadId));
      assert.strictEqual(stored.sourceRunCount, 2);
      assert.strictEqual(stored.sourceRunId, runId);
      assert.deepStrictEqual(counts, [2]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("queued updates use the model selected while waiting for the project lock", () => {
  const entered = Deferred.makeUnsafe<void>();
  const queued = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const models: string[] = [];
  const layer = makeHarness({
    settings: { projectMemoryEnabled: true, projectMemoryModelSelection: defaultModel },
    afterThreadRead: (id) =>
      id === "next" ? Deferred.succeed(queued, undefined).pipe(Effect.asVoid) : Effect.void,
    generateProjectMemoryEntry: (input) =>
      Effect.gen(function* () {
        models.push(input.modelSelection.model);
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return summaryFor(input.threadTitle);
      }),
  });
  return Effect.gen(function* () {
    const service = yield* ProjectMemoryService.ProjectMemoryService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = yield* seedProject({ id: "model", title: "Model" });
    const first = yield* seedWork(projectId, "first");
    const next = yield* seedWork(projectId, "next");
    const holder = yield* service.syncThread({ threadId: first }).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    const waiting = yield* service
      .syncThread({ threadId: next })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(queued);
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { projectMemoryModelSelection: { ...defaultModel, model: "new-model" } },
      },
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(waiting);
    assert.deepStrictEqual(models, [defaultModel.model, "new-model"]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "drops deleted, fenced and fully rolled-back entries, and discards generation if a thread moves",
  () => {
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      generateProjectMemoryEntry: (input) =>
        Effect.gen(function* () {
          if (input.previousEntry && input.userTurnCount === 2) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }
          return summaryFor(input.threadTitle);
        }),
    });
    return Effect.gen(function* () {
      const service = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = yield* seedProject({ id: "cleanup", title: "Cleanup" });
      const destination = yield* seedProject({ id: "destination", title: "Destination" });
      const deleted = yield* seedWork(projectId, "deleted");
      const rolledBack = yield* seedWork(projectId, "rolled-back");
      const moved = yield* seedWork(projectId, "moved", true);
      const fenced = yield* seedWork(projectId, "fenced");
      yield* service.buildHistoricalMemory({ projectId });
      assert.strictEqual((yield* service.readMemory({ projectId })).entryCount, 4);
      yield* changeThread(deleted, { deletedAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z") });
      yield* changeThread(fenced, { linkOrigin: fencedOrigin });
      yield* changeLastRun(rolledBack, "rolled_back");
      for (const threadId of [deleted, rolledBack, fenced]) {
        assert.deepStrictEqual(yield* service.syncThread({ threadId }), { status: "ineligible" });
      }
      assert.strictEqual((yield* service.readMemory({ projectId })).entryCount, 1);
      yield* changeLastRun(moved, "completed");
      const active = yield* service.syncThread({ threadId: moved }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* changeThread(moved, { projectId: destination });
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(active), { status: "ineligible" });
      assert.strictEqual((yield* service.readMemory({ projectId })).content, "");
      assert.strictEqual((yield* service.readMemory({ projectId: destination })).entryCount, 0);

      const alreadyMoved = yield* seedWork(projectId, "moved-before-sync");
      yield* service.syncThread({ threadId: alreadyMoved });
      yield* changeThread(alreadyMoved, { projectId: destination });
      yield* service.syncThread({ threadId: alreadyMoved });
      assert.strictEqual((yield* service.readMemory({ projectId })).entryCount, 0);
      assert.strictEqual((yield* service.readMemory({ projectId: destination })).entryCount, 1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps the previous valid entry when the new turn rolls back during generation", () => {
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const layer = makeHarness({
    settings: { projectMemoryEnabled: true },
    generateProjectMemoryEntry: (input) =>
      Effect.gen(function* () {
        if (input.userTurnCount === 2) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }
        return summaryFor(`Turn ${input.userTurnCount}`);
      }),
  });
  return Effect.gen(function* () {
    const service = yield* ProjectMemoryService.ProjectMemoryService;
    const projectId = yield* seedProject({ id: "rollback", title: "Rollback" });
    const threadId = yield* seedWork(projectId, "partial", true);
    yield* service.syncThread({ threadId });
    const previous = yield* service.readMemory({ projectId });
    assert.include(previous.content, "Turn 1");
    yield* changeLastRun(threadId, "completed");
    const active = yield* service.syncThread({ threadId }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* changeLastRun(threadId, "rolled_back");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(active);
    assert.deepStrictEqual(yield* service.readMemory({ projectId }), previous);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "prunes stale entries without removing a failed refresh or a new thread added during backfill",
  () => {
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      generateProjectMemoryEntry: (input) =>
        Effect.gen(function* () {
          if (input.previousEntry && input.userTurnCount === 2) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return yield* new TextGenerationError({
              operation: "generateProjectMemoryEntry",
              detail: "Unavailable",
            });
          }
          return summaryFor(input.threadTitle);
        }),
    });
    return Effect.gen(function* () {
      const service = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = yield* seedProject({ id: "prune", title: "Prune" });
      const destination = yield* seedProject({ id: "destination", title: "Destination" });
      const deleted = yield* seedWork(projectId, "deleted");
      const rolledBack = yield* seedWork(projectId, "rolled-back");
      const moved = yield* seedWork(projectId, "moved");
      const failed = yield* seedWork(projectId, "failed-refresh", true);
      yield* service.buildHistoricalMemory({ projectId });
      yield* changeLastRun(rolledBack, "rolled_back");
      yield* changeThread(deleted, { deletedAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z") });
      yield* changeThread(moved, { projectId: destination });
      yield* changeLastRun(failed, "completed");
      const backfill = yield* service.buildHistoricalMemory({ projectId }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const added = yield* seedWork(projectId, "newly-added");
      const sync = yield* service
        .syncThread({ threadId: added })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(sync);
      assert.strictEqual((yield* Fiber.join(backfill)).totalFailedThreads, 1);
      const memory = yield* service.readMemory({ projectId });
      assert.strictEqual(memory.entryCount, 2);
      assert.include(memory.content, failed);
      assert.include(memory.content, added);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("continues a global build if the first project is deleted during generation", () => {
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const layer = makeHarness({
    settings: { projectMemoryEnabled: true },
    generateProjectMemoryEntry: (input) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return summaryFor(input.threadTitle);
      }),
  });
  return Effect.gen(function* () {
    const service = yield* ProjectMemoryService.ProjectMemoryService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const first = yield* seedProject({ id: "a", title: "First" });
    const second = yield* seedProject({ id: "b", title: "Second" });
    yield* seedWork(first, "removed");
    yield* seedWork(second, "kept");
    const running = yield* service.buildHistoricalMemory({}).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const deletedAt = "2026-12-05T00:00:00.000Z";
    yield* projects.apply({
      sequence: 2,
      eventId: EventId.make("event:delete:first"),
      aggregateKind: "project",
      aggregateId: first,
      occurredAt: deletedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.deleted",
      payload: { projectId: first, deletedAt },
    });
    yield* Deferred.succeed(release, undefined);
    const result = yield* Fiber.join(running);
    assert.deepStrictEqual(
      result.projects.map((project) => project.projectId),
      [second],
    );
    assert.strictEqual(result.totalUpdatedEntries, 1);
    assert.include((yield* service.readMemory({ projectId: second })).content, "kept");
    assert.strictEqual(
      (yield* Effect.flip(service.buildHistoricalMemory({ projectId: first }))).reason,
      "project-not-found",
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "skips automatic sync when disabled, reads existing memory even after disabling, and deduplicates up-to-date runs",
  () => {
    const calls: Array<TextGeneration.ProjectMemoryEntryGenerationInput> = [];
    const layer = makeHarness({
      settings: { projectMemoryEnabled: false },
      generateProjectMemoryEntry: (input) => {
        calls.push(input);
        return Effect.succeed({
          skip: false,
          title: "Fix retry loop",
          task: "Fixed infinite retry loop in RPC reconnect.",
          problem: "Failed handshakes retried without backoff.",
          solution: "Added exponential backoff with jitter.",
          postmortem: {
            introducedBy: "Reconnect handler reset backoff counter on every socket close.",
            resolvedBy: "Preserved attempt count until handshake succeeds.",
          },
        });
      },
    });

    return Effect.gen(function* () {
      const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = yield* seedProject({ id: "proj-toggle", title: "Sunbringer" });
      const threadId = yield* seedThread({
        projectId,
        threadId: "thread-retry",
        title: "Fix retry loop",
        updatedAt: "2026-12-03T10:00:00.000Z",
        turns: [
          {
            runId: "run-1",
            userText: "Fix the infinite reconnect loop.",
            assistantText: "Preserved backoff attempts across socket close.",
          },
        ],
      });

      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId, requireEnabled: true }), {
        status: "disabled",
      });
      yield* memoryService.scheduleAfterRunCompleted({
        projectId,
        threadId,
        runId: RunId.make("run-1"),
      });
      assert.strictEqual(calls.length, 0);

      // Turning on project memory does NOT automatically backfill historical threads.
      yield* settings.updateSettings({ projectMemoryEnabled: true });
      assert.strictEqual((yield* memoryService.readMemory({ projectId })).entryCount, 0);
      assert.strictEqual(calls.length, 0);

      // Syncing once updates Memory.md with deterministic thread link and postmortem.
      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId, requireEnabled: true }), {
        status: "updated",
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0]?.userTurnCount, 1);

      // Re-syncing the same completed run is a no-op without another LLM call.
      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId, requireEnabled: true }), {
        status: "up-to-date",
      });
      assert.strictEqual(calls.length, 1);

      // Disabling project memory still allows reading Memory.md.
      yield* settings.updateSettings({ projectMemoryEnabled: false });
      const memory = yield* memoryService.readMemory({ projectId });
      assert.strictEqual(memory.entryCount, 1);
      assert.include(
        memory.content,
        `[Fix retry loop](t3-thread://v2/${envId}/${threadId}) (\`threadId: ${threadId}\`)`,
      );
      assert.include(memory.content, "- **Postmortem**:");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "passes previousEntry and multi-turn userTurnCount on subsequent runs and updates in place",
  () => {
    const calls: Array<TextGeneration.ProjectMemoryEntryGenerationInput> = [];
    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      generateProjectMemoryEntry: (input) => {
        calls.push(input);
        return Effect.succeed({
          skip: false,
          title: input.previousEntry ? "Add cache (with invalidation fix)" : "Add cache",
          task: "Implemented response cache.",
          problem: "Repeated queries hit disk.",
          solution: input.previousEntry
            ? "Added LRU cache and invalidated on write."
            : "Added LRU cache.",
          postmortem:
            input.userTurnCount > 1
              ? {
                  introducedBy: "Initial cache did not invalidate after writes.",
                  resolvedBy: "Cleared cache keys inside write transaction.",
                }
              : null,
        });
      },
    });

    return Effect.gen(function* () {
      const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
      const sink = yield* EventSink.EventSinkV2;
      const projectId = yield* seedProject({ id: "proj-multi", title: "CacheApp" });
      const threadId = yield* seedThread({
        projectId,
        threadId: "thread-cache",
        title: "Add cache",
        updatedAt: "2026-12-03T10:00:00.000Z",
        turns: [
          {
            runId: "run-1",
            userText: "Add caching to project reads.",
            assistantText: "Added an in-memory LRU cache.",
          },
        ],
      });

      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId }), { status: "updated" });
      assert.isUndefined(calls[0]?.previousEntry);

      // User follows up with a correction on turn 2.
      const turn2At = DateTime.makeUnsafe("2026-12-03T11:00:00.000Z");
      const run2 = RunId.make("run-2");
      const userMsg2 = MessageId.make("msg:user:run-2");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:msg:user:run-2"),
            type: "message.updated",
            threadId,
            runId: run2,
            occurredAt: turn2At,
            payload: {
              id: userMsg2,
              threadId,
              runId: run2,
              nodeId: null,
              role: "user",
              text: "Wait, writes now serve stale data! Invalidate on write.",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: turn2At,
              updatedAt: turn2At,
            },
          },
          {
            id: EventId.make("evt:run:run-2"),
            type: "run.created",
            threadId,
            runId: run2,
            occurredAt: turn2At,
            payload: {
              id: run2,
              threadId,
              ordinal: 2,
              providerInstanceId: codexInstance,
              modelSelection: defaultModel,
              providerThreadId: null,
              userMessageId: userMsg2,
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: turn2At,
              startedAt: turn2At,
              completedAt: turn2At,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("evt:msg:assistant:run-2"),
            type: "message.updated",
            threadId,
            runId: run2,
            occurredAt: turn2At,
            payload: {
              id: MessageId.make("msg:assistant:run-2"),
              threadId,
              runId: run2,
              nodeId: null,
              role: "assistant",
              text: "Fixed: writes now invalidate affected keys.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: turn2At,
              updatedAt: turn2At,
            },
          },
        ],
      });

      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId }), { status: "updated" });
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[1]?.userTurnCount, 2);
      assert.strictEqual(calls[1]?.previousEntry?.title, "Add cache");

      const memory = yield* memoryService.readMemory({ projectId });
      assert.strictEqual(memory.entryCount, 1);
      assert.include(memory.content, "Add cache (with invalidation fix)");
      assert.include(memory.content, "Cleared cache keys inside write transaction.");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "backfills active and archived top-level threads, skips subagents/side-chats/trivial threads, continues past per-thread failures, and rejects overlapping backfills",
  () => {
    const firstBlocked = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();
    const generatedFor: Array<string> = [];

    const layer = makeHarness({
      settings: { projectMemoryEnabled: true },
      generateProjectMemoryEntry: (input) =>
        Effect.gen(function* () {
          generatedFor.push(input.threadTitle);
          if (input.threadTitle === "Archived fix") {
            yield* Deferred.succeed(firstBlocked, undefined);
            yield* Deferred.await(releaseFirst);
          }
          if (input.threadTitle === "Failing thread") {
            return yield* new TextGenerationError({
              operation: "generateProjectMemoryEntry",
              detail: "model unavailable",
            });
          }
          if (input.threadTitle === "Greeting") {
            return {
              skip: true,
              title: "",
              task: "",
              problem: "",
              solution: "",
              postmortem: null,
            };
          }
          return {
            skip: false,
            title: input.threadTitle,
            task: `Completed ${input.threadTitle}.`,
            problem: "Needed change.",
            solution: "Implemented cleanly.",
            postmortem: null,
          };
        }),
    });

    return Effect.gen(function* () {
      const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const enabledProject = yield* seedProject({ id: "proj-enabled", title: "EnabledProj" });
      const disabledProject = yield* seedProject({ id: "proj-disabled", title: "DisabledProj" });
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [disabledProject]: { projectMemoryEnabled: false },
        },
      });

      const parentThread = yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-archived",
        title: "Archived fix",
        updatedAt: "2026-12-01T10:00:00.000Z",
        archivedAt: "2026-12-02T00:00:00.000Z",
        turns: [{ runId: "run-a", userText: "Fix crash", assistantText: "Fixed crash." }],
      });
      yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-greeting",
        title: "Greeting",
        updatedAt: "2026-12-02T10:00:00.000Z",
        turns: [{ runId: "run-g", userText: "hi", assistantText: "hello!" }],
      });
      yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-failing",
        title: "Failing thread",
        updatedAt: "2026-12-03T10:00:00.000Z",
        turns: [{ runId: "run-f", userText: "Do work", assistantText: "Done." }],
      });
      yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-subagent",
        title: "Subagent work",
        updatedAt: "2026-12-03T11:00:00.000Z",
        subagentParent: parentThread,
        turns: [{ runId: "run-s", userText: "Subtask", assistantText: "Done." }],
      });
      yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-sidechat",
        title: "Side chat",
        updatedAt: "2026-12-03T12:00:00.000Z",
        sideChat: true,
        turns: [{ runId: "run-sc", userText: "Quick question", assistantText: "Quick answer." }],
      });
      yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-failed-run-only",
        title: "Failed run only",
        updatedAt: "2026-12-03T13:00:00.000Z",
        turns: [{ runId: "run-fail", status: "failed", userText: "Try", assistantText: "Err" }],
      });
      const fenced = yield* seedThread({
        projectId: enabledProject,
        threadId: "thread-fenced",
        title: "Restricted peer work",
        linkOrigin: fencedOrigin,
        updatedAt: "2026-12-03T13:30:00.000Z",
        turns: [{ runId: "run-peer", userText: "Peer request", assistantText: "Peer response" }],
      });
      assert.deepStrictEqual(yield* memoryService.syncThread({ threadId: fenced }), {
        status: "ineligible",
      });
      yield* memoryService.scheduleAfterRunCompleted({
        projectId: enabledProject,
        threadId: fenced,
        runId: RunId.make("run-peer"),
      });

      // Explicit build on a disabled project fails with "disabled".
      const disabledErr = yield* Effect.flip(
        memoryService.buildHistoricalMemory({ projectId: disabledProject }),
      );
      assert.strictEqual(disabledErr.reason, "disabled");

      // Start environment-wide backfill and confirm overlapping backfill fails with "busy".
      const running = yield* memoryService
        .buildHistoricalMemory({})
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(firstBlocked);

      const busyErr = yield* Effect.flip(
        memoryService.buildHistoricalMemory({ projectId: enabledProject }),
      );
      assert.strictEqual(busyErr.reason, "busy");

      yield* Deferred.succeed(releaseFirst, undefined);
      const summary = yield* Fiber.join(running);

      assert.strictEqual(summary.projects.length, 1);
      assert.strictEqual(summary.projects[0]?.projectId, enabledProject);
      assert.strictEqual(summary.totalProcessedThreads, 3);
      assert.strictEqual(summary.totalUpdatedEntries, 1);
      assert.strictEqual(summary.totalSkippedThreads, 1);
      assert.strictEqual(summary.totalFailedThreads, 1);
      assert.deepStrictEqual(generatedFor, ["Archived fix", "Greeting", "Failing thread"]);

      const memory = yield* memoryService.readMemory({ projectId: enabledProject });
      assert.strictEqual(memory.entryCount, 1);
      assert.isNotNull(memory.lastBackfillAt);
      assert.include(memory.content, "## Archived fix (2026-12-01)");
      assert.notInclude(memory.content, "Restricted peer work");

      // Running backfill a second time does not re-call the LLM for already-indexed or skipped threads.
      generatedFor.length = 0;
      const secondSummary = yield* memoryService.buildHistoricalMemory({
        projectId: enabledProject,
      });
      assert.strictEqual(secondSummary.totalUpdatedEntries, 0);
      assert.strictEqual(secondSummary.totalSkippedThreads, 2);
      assert.strictEqual(secondSummary.totalFailedThreads, 1);
      assert.deepStrictEqual(generatedFor, ["Failing thread"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("scheduleAfterRunCompleted runs asynchronously and commits Memory.md", () => {
  const written = Deferred.makeUnsafe<ProjectMemoryStore.UpsertProjectMemoryThreadEntryInput>();
  const layer = makeHarness({
    settings: { projectMemoryEnabled: true },
    onUpsert: (input) => Deferred.succeed(written, input).pipe(Effect.asVoid),
    generateProjectMemoryEntry: () =>
      Effect.succeed({
        skip: false,
        title: "Add health endpoint",
        task: "Added /healthz handler.",
        problem: "Load balancer lacked readiness probe.",
        solution: "Registered lightweight GET /healthz route.",
        postmortem: null,
      }),
  });

  return Effect.gen(function* () {
    const memoryService = yield* ProjectMemoryService.ProjectMemoryService;
    const projectId = yield* seedProject({ id: "proj-auto", title: "AutoProj" });
    const threadId = yield* seedThread({
      projectId,
      threadId: "thread-auto",
      title: "Add health endpoint",
      updatedAt: "2026-12-04T09:00:00.000Z",
      turns: [
        {
          runId: "run-auto-1",
          userText: "Add a /healthz route.",
          assistantText: "Added GET /healthz returning 200 OK.",
        },
      ],
    });

    yield* memoryService.scheduleAfterRunCompleted({
      projectId,
      threadId,
      runId: RunId.make("run-auto-1"),
    });
    const upserted = yield* Deferred.await(written);
    assert.strictEqual(upserted.threadId, threadId);

    const memory = yield* memoryService.readMemory({ projectId });
    assert.strictEqual(memory.entryCount, 1);
    assert.include(memory.content, "## Add health endpoint (2026-12-04)");
  }).pipe(Effect.provide(layer));
});
