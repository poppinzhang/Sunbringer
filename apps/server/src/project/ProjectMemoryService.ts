import {
  IsoDateTime,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectMemoryError,
  type ProjectBuildMemoryInput,
  type ProjectBuildMemoryProjectResult,
  type ProjectBuildMemoryResult,
  type ProjectMemory,
  type ProjectReadMemoryInput,
} from "@t3tools/contracts/project";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveProjectMemoryModelSelection } from "@t3tools/shared/serverSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectMemoryStore from "./ProjectMemoryStore.ts";

const MAX_MEMORY_CONVERSATION_CHARS = 24_000;
const MAX_MEMORY_FIRST_MESSAGE_CHARS = 6_000;
const OMITTED_CONVERSATION_MARKER = "\n\n[... earlier conversation turns omitted ...]\n\n";
const TRUNCATED_SUFFIX = "\n[... truncated ...]";
const TRUNCATED_PREFIX = "[... truncated ...]\n";

export type ProjectMemorySyncThreadResult =
  | { readonly status: "disabled" }
  | { readonly status: "ineligible" }
  | { readonly status: "up-to-date" }
  | { readonly status: "skipped" }
  | { readonly status: "updated" };

interface ActiveBackfillsState {
  readonly global: boolean;
  readonly projects: ReadonlySet<ProjectId>;
}

function isMemoryEligibleThread(
  thread: Pick<OrchestrationV2AppThread, "deletedAt" | "delegatedFrom" | "lineage" | "linkOrigin">,
): boolean {
  return (
    thread.deletedAt === null &&
    (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin)) &&
    thread.delegatedFrom == null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true
  );
}

function formatMessageText(message: OrchestrationV2ConversationMessage): string {
  const trimmed = message.text.trim();
  if (trimmed.length > 0) return trimmed;
  if (message.attachments.length > 0) {
    const names = message.attachments.map((attachment) => attachment.name).join(", ");
    return `[Attachments: ${names}]`;
  }
  return "";
}

function truncateStart(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  return `${text.slice(0, budget).toWellFormed()}${TRUNCATED_SUFFIX}`;
}

function truncateEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - TRUNCATED_PREFIX.length);
  return `${TRUNCATED_PREFIX}${text.slice(-budget).toWellFormed()}`;
}

function extractMemoryConversation(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  completedRuns: ReadonlyArray<OrchestrationV2Run>,
  historyOrigin: OrchestrationV2AppThread["historyOrigin"],
): { readonly conversation: string; readonly userTurnCount: number } | null {
  const completedRunIds = new Set(completedRuns.map((run) => run.id));
  const completedUserMessageIds = new Set(completedRuns.map((run) => run.userMessageId));
  const blocks: Array<{ readonly role: "user" | "assistant"; readonly formatted: string }> = [];
  let userTurnCount = 0;
  let assistantCount = 0;

  for (const message of messages) {
    if (message.streaming) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const completed =
      message.runId === null ? historyOrigin === "v1_import" : completedRunIds.has(message.runId);
    if (!completed && !(message.role === "user" && completedUserMessageIds.has(message.id)))
      continue;
    if (
      message.idleCompaction !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.notification !== undefined
    ) {
      continue;
    }
    const body = formatMessageText(message);
    if (body.length === 0) continue;
    if (message.role === "user") userTurnCount += 1;
    else assistantCount += 1;
    const speaker = message.role === "user" ? "User" : "Assistant";
    blocks.push({ role: message.role, formatted: `${speaker}:\n${body}` });
  }

  if (userTurnCount === 0 || assistantCount === 0) return null;

  const full = blocks.map((block) => block.formatted).join("\n\n");
  if (full.length <= MAX_MEMORY_CONVERSATION_CHARS) {
    return { conversation: full, userTurnCount };
  }

  const firstUserIndex = blocks.findIndex((block) => block.role === "user");
  const headIndex = firstUserIndex >= 0 ? firstUserIndex : 0;
  const head = truncateStart(blocks[headIndex]!.formatted, MAX_MEMORY_FIRST_MESSAGE_CHARS);
  const tailBudget = Math.max(
    512,
    MAX_MEMORY_CONVERSATION_CHARS - head.length - OMITTED_CONVERSATION_MARKER.length,
  );

  const keptTail: Array<string> = [];
  let tailLength = 0;
  for (let index = blocks.length - 1; index > headIndex; index -= 1) {
    const candidate = blocks[index]!.formatted;
    const separator = keptTail.length === 0 ? 0 : 2;
    if (tailLength + separator + candidate.length <= tailBudget) {
      keptTail.push(candidate);
      tailLength += separator + candidate.length;
      continue;
    }
    if (keptTail.length === 0) {
      keptTail.push(truncateEnd(candidate, tailBudget));
    }
    break;
  }

  keptTail.reverse();
  const conversation =
    keptTail.length === 0 ? head : `${head}${OMITTED_CONVERSATION_MARKER}${keptTail.join("\n\n")}`;
  return { conversation, userTurnCount };
}

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly readMemory: (
      input: ProjectReadMemoryInput,
    ) => Effect.Effect<ProjectMemory, ProjectMemoryError>;
    readonly syncThread: (input: {
      readonly threadId: ThreadId;
      readonly expectedProjectId?: ProjectId;
      readonly runId?: RunId;
      readonly requireEnabled?: boolean;
    }) => Effect.Effect<ProjectMemorySyncThreadResult, ProjectMemoryError>;
    readonly scheduleAfterRunCompleted: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<void>;
    readonly buildHistoricalMemory: (
      input: ProjectBuildMemoryInput,
    ) => Effect.Effect<ProjectBuildMemoryResult, ProjectMemoryError>;
  }
>()("t3/project/ProjectMemoryService") {}

const make = Effect.gen(function* () {
  const store = yield* ProjectMemoryStore.ProjectMemoryStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  const projectSemaphores = new Map<ProjectId, Semaphore.Semaphore>();
  const pendingThreadSyncs = yield* FiberMap.make<ThreadId>();
  const activeBackfills = yield* Ref.make<ActiveBackfillsState>({
    global: false,
    projects: new Set<ProjectId>(),
  });

  const withProjectLock = <A, E, R>(
    projectId: ProjectId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    let semaphore = projectSemaphores.get(projectId);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(1);
      projectSemaphores.set(projectId, semaphore);
    }
    return semaphore.withPermits(1)(effect);
  };

  const acquireBackfill = (projectId: ProjectId | undefined) =>
    Ref.modify(activeBackfills, (state) => {
      if (projectId === undefined) {
        if (state.global || state.projects.size > 0) return [false, state] as const;
        return [true, { ...state, global: true }] as const;
      }
      if (state.global || state.projects.has(projectId)) return [false, state] as const;
      const next = new Set(state.projects);
      next.add(projectId);
      return [true, { ...state, projects: next }] as const;
    });

  const releaseBackfill = (projectId: ProjectId | undefined) =>
    Ref.update(activeBackfills, (state) => {
      if (projectId === undefined) {
        return { ...state, global: false };
      }
      const next = new Set(state.projects);
      next.delete(projectId);
      return { ...state, projects: next };
    });

  const listProjectCandidateThreadIds = Effect.fn(
    "ProjectMemoryService.listProjectCandidateThreadIds",
  )(function (projectId: ProjectId) {
    return sql<{ readonly threadId: ThreadId }>`
      SELECT t.thread_id AS "threadId"
      FROM orchestration_v2_projection_threads t
      WHERE t.project_id = ${projectId}
        AND t.deleted_at IS NULL
        AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
        AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
        AND (
          json_extract(t.payload_json, '$.linkOrigin') IS NULL
          OR json_extract(t.payload_json, '$.linkOrigin.access') = 'full-access'
          OR json_extract(t.payload_json, '$.linkOrigin.adopted') = 1
        )
        AND EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = t.thread_id AND r.status = 'completed'
        )
      ORDER BY t.updated_at ASC, t.thread_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map((row) => row.threadId)),
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(new ProjectMemoryError({ projectId, reason: "read", cause })),
      }),
    );
  });

  const readMemory: ProjectMemoryService["Service"]["readMemory"] = Effect.fn(
    "ProjectMemoryService.readMemory",
  )(function (input) {
    return store.readMemory(input.projectId);
  });

  const nowIso = Effect.map(DateTime.now, (now) => IsoDateTime.make(DateTime.formatIso(now)));

  const readThread = <A>(effect: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>) =>
    effect.pipe(
      Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
      Effect.mapError((cause) => new ProjectMemoryError({ reason: "read", cause })),
    );

  const readProject = Effect.fn("ProjectMemoryService.readProject")(function (
    projectId: ProjectId,
  ) {
    return projects
      .get(projectId)
      .pipe(
        Effect.mapError((cause) => new ProjectMemoryError({ projectId, reason: "read", cause })),
      );
  });

  const readEffectiveSettings = Effect.fn("ProjectMemoryService.readEffectiveSettings")(function (
    project: ProjectStore.ProjectRow,
  ) {
    return serverSettings.getSettings.pipe(
      Effect.map(
        (settings) => resolveProjectSettings(settings, project.projectId, project).settings,
      ),
      Effect.mapError(
        (cause) => new ProjectMemoryError({ projectId: project.projectId, reason: "read", cause }),
      ),
    );
  });

  const removeIneligible = Effect.fn("ProjectMemoryService.removeIneligible")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    yield* store.deleteThreadEntry(projectId, threadId, yield* nowIso);
    return { status: "ineligible" as const };
  });

  // The final ownership check and write must be atomic with respect to moves, purges and rollbacks.
  const saveCurrentEntry = Effect.fn("ProjectMemoryService.saveCurrentEntry")(
    function* (
      entry: ProjectMemoryStore.UpsertProjectMemoryThreadEntryInput,
      previousRunId: RunId | null,
    ) {
      const { projectId, threadId, sourceRunId } = entry;
      const latest = yield* readThread(projections.getThreadShell(threadId));
      if (latest === null || latest.projectId !== projectId || !isMemoryEligibleThread(latest)) {
        return yield* removeIneligible(projectId, threadId);
      }
      const sources = yield* sql<{ readonly runId: RunId }>`
        SELECT run_id AS "runId" FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'completed'
          AND run_id IN (${sourceRunId}, ${previousRunId})
      `;
      if (sources.length === 0) return yield* removeIneligible(projectId, threadId);
      if (!sources.some((source) => source.runId === sourceRunId)) {
        return { status: "skipped" as const };
      }
      if (previousRunId === null) {
        // A thread moved before this sync may still have an entry in its former project.
        yield* store.deleteEntriesForThread(threadId, entry.updatedAt);
      }
      yield* store.upsertThreadEntry(entry);
      return { status: entry.skipped ? ("skipped" as const) : ("updated" as const) };
    },
    (effect, entry) =>
      sql.withTransaction(effect).pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(
              new ProjectMemoryError({ projectId: entry.projectId, reason: "write", cause }),
            ),
        }),
      ),
  );

  const syncThread: ProjectMemoryService["Service"]["syncThread"] = Effect.fn(
    "ProjectMemoryService.syncThread",
  )(function* (input) {
    const shell = yield* readThread(projections.getThreadShell(input.threadId));
    if (shell === null) {
      // Deleted threads have no shell from which to recover the owning project.
      yield* store.deleteEntriesForThread(input.threadId, yield* nowIso);
      return { status: "ineligible" as const };
    }
    const projectId = shell.projectId;
    if (input.expectedProjectId !== undefined && input.expectedProjectId !== projectId) {
      return yield* removeIneligible(input.expectedProjectId, input.threadId);
    }

    return yield* withProjectLock(
      projectId,
      Effect.gen(function* () {
        const records = yield* readThread(
          projections.getThreadRecords(input.threadId, ["messages", "runs"], {
            messageRoles: ["user", "assistant"],
          }),
        );
        const projectOption = yield* readProject(projectId);
        if (Option.isNone(projectOption)) return yield* removeIneligible(projectId, input.threadId);
        const project = projectOption.value;
        const currentSettings = yield* readEffectiveSettings(project);
        if (input.requireEnabled !== false && !currentSettings.projectMemoryEnabled) {
          return { status: "disabled" as const };
        }
        if (
          records === null ||
          records.thread.projectId !== projectId ||
          !isMemoryEligibleThread(records.thread)
        ) {
          return yield* removeIneligible(projectId, input.threadId);
        }

        const completedRuns = records.runs
          .filter((run) => run.status === "completed")
          .toSorted((a, b) => a.ordinal - b.ordinal);
        const latestCompletedRun = completedRuns.at(-1);
        if (latestCompletedRun === undefined)
          return yield* removeIneligible(projectId, input.threadId);
        const sourceRunId = latestCompletedRun.id;
        const sourceRunCount = completedRuns.length;
        const existing = yield* store.getEntry(projectId, records.thread.id);
        if (
          Option.isSome(existing) &&
          existing.value.sourceRunId === sourceRunId &&
          existing.value.sourceRunCount === sourceRunCount
        ) {
          return { status: "up-to-date" as const };
        }

        const extracted = extractMemoryConversation(
          records.messages,
          completedRuns,
          records.thread.historyOrigin,
        );
        if (extracted === null) {
          return { status: "skipped" as const };
        }

        const worktreePath = records.thread.worktreePath;
        const worktreeExists =
          worktreePath !== null &&
          (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
        const cwd = worktreeExists ? worktreePath : project.workspaceRoot;

        const providers = Option.isSome(providerRegistry)
          ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const modelSelection = resolveProjectMemoryModelSelection(
          currentSettings,
          providers,
          projectId,
        );
        const previousEntry =
          Option.isSome(existing) &&
          !existing.value.skipped &&
          completedRuns.some((run) => run.id === existing.value.sourceRunId)
            ? existing.value.summary
            : undefined;

        const generated = yield* textGeneration
          .generateProjectMemoryEntry({
            cwd,
            projectTitle: project.title,
            threadTitle: records.thread.title,
            conversation: extracted.conversation,
            userTurnCount: extracted.userTurnCount,
            ...(previousEntry === undefined ? {} : { previousEntry }),
            modelSelection,
            projectId,
          })
          .pipe(
            Effect.catchTags({
              TextGenerationError: (cause) =>
                Effect.fail(
                  new ProjectMemoryError({ projectId, reason: "generation-failed", cause }),
                ),
            }),
          );

        if (
          input.requireEnabled !== false &&
          !(yield* readEffectiveSettings(project)).projectMemoryEnabled
        ) {
          return { status: "disabled" as const };
        }

        const environmentId = yield* environmentIdentity.getEnvironmentId;
        const threadLink = formatThreadLink(
          { environmentId, threadId: records.thread.id },
          records.thread.title,
        );
        const effectiveSkip =
          generated.skip ||
          (generated.task.trim().length === 0 &&
            generated.problem.trim().length === 0 &&
            generated.solution.trim().length === 0);
        const updatedAt = yield* nowIso;
        const threadUpdatedAt = IsoDateTime.make(DateTime.formatIso(records.thread.updatedAt));

        return yield* saveCurrentEntry(
          {
            projectId,
            threadId: records.thread.id,
            threadTitle: records.thread.title,
            threadLink,
            sourceRunId,
            sourceRunCount,
            threadUpdatedAt,
            skipped: effectiveSkip,
            summary: {
              title: generated.title.trim() || records.thread.title,
              task: generated.task,
              problem: generated.problem,
              solution: generated.solution,
              postmortem: generated.postmortem,
            },
            updatedAt,
          },
          Option.isSome(existing) ? existing.value.sourceRunId : null,
        );
      }),
    );
  });

  const scheduleAfterRunCompleted: ProjectMemoryService["Service"]["scheduleAfterRunCompleted"] =
    Effect.fn("ProjectMemoryService.scheduleAfterRunCompleted")(function* (input) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read settings before scheduling project memory update", {
            projectId: input.projectId,
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (settings === undefined) return;
      const effective = resolveProjectSettings(settings, input.projectId).settings;
      if (!effective.projectMemoryEnabled) return;
      yield* syncThread({
        expectedProjectId: input.projectId,
        threadId: input.threadId,
        runId: input.runId,
        requireEnabled: true,
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to update project memory after run completion", {
                projectId: input.projectId,
                threadId: input.threadId,
                runId: input.runId,
                cause,
              }),
        ),
        FiberMap.run(pendingThreadSyncs, input.threadId),
        Effect.asVoid,
      );
    });

  const buildProject = Effect.fn("ProjectMemoryService.buildProject")(function* (
    project: ProjectStore.ProjectRow,
  ) {
    const candidateThreadIds = yield* listProjectCandidateThreadIds(project.projectId);
    let processedThreads = 0;
    let updatedEntries = 0;
    let skippedThreads = 0;
    let failedThreads = 0;

    let disabled = false;
    for (const threadId of candidateThreadIds) {
      const outcome = yield* Effect.result(
        syncThread({ threadId, expectedProjectId: project.projectId, requireEnabled: true }),
      );
      if (outcome._tag === "Failure") {
        yield* Effect.logWarning("Historical project memory thread sync failed", {
          projectId: project.projectId,
          threadId,
          reason: outcome.failure.reason,
          cause: outcome.failure.cause,
        });
        processedThreads += 1;
        failedThreads += 1;
        continue;
      }
      if (outcome.success.status === "disabled") {
        disabled = true;
        break;
      }
      switch (outcome.success.status) {
        case "ineligible":
          break;
        case "updated":
          processedThreads += 1;
          updatedEntries += 1;
          break;
        case "up-to-date":
        case "skipped":
          processedThreads += 1;
          skippedThreads += 1;
          break;
      }
    }

    if (!disabled) {
      yield* withProjectLock(
        project.projectId,
        Effect.gen(function* () {
          if (!(yield* readEffectiveSettings(project)).projectMemoryEnabled) return;
          // Re-list after generation: new automatic entries and failed refreshes are still valid.
          const eligibleThreadIds = yield* listProjectCandidateThreadIds(project.projectId);
          const timestamp = yield* nowIso;
          yield* store.pruneEntriesNotIn(project.projectId, eligibleThreadIds, timestamp);
          yield* store.recordBackfill(project.projectId, timestamp);
        }),
      );
    }
    return {
      projectId: project.projectId,
      projectTitle: project.title,
      processedThreads,
      updatedEntries,
      skippedThreads,
      failedThreads,
    };
  });

  const buildHistoricalMemory: ProjectMemoryService["Service"]["buildHistoricalMemory"] = Effect.fn(
    "ProjectMemoryService.buildHistoricalMemory",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catchTags({
        ServerSettingsError: (cause) =>
          Effect.fail(
            new ProjectMemoryError({
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              reason: "read",
              cause,
            }),
          ),
      }),
    );

    let targets: ReadonlyArray<ProjectStore.ProjectRow>;
    if (input.projectId !== undefined) {
      const targetProjectId = input.projectId;
      const projectOption = yield* readProject(targetProjectId);
      if (Option.isNone(projectOption)) {
        return yield* new ProjectMemoryError({
          projectId: targetProjectId,
          reason: "project-not-found",
        });
      }
      const effective = resolveProjectSettings(
        settings,
        projectOption.value.projectId,
        projectOption.value,
      ).settings;
      if (!effective.projectMemoryEnabled) {
        return yield* new ProjectMemoryError({
          projectId: targetProjectId,
          reason: "disabled",
        });
      }
      targets = [projectOption.value];
    } else {
      const activeProjects = yield* projects.list().pipe(
        Effect.catchTags({
          ProjectStoreV2Error: (cause) =>
            Effect.fail(new ProjectMemoryError({ reason: "read", cause })),
        }),
      );
      targets = activeProjects.filter(
        (project) =>
          resolveProjectSettings(settings, project.projectId, project).settings
            .projectMemoryEnabled,
      );
    }

    const acquired = yield* acquireBackfill(input.projectId);
    if (!acquired) {
      return yield* new ProjectMemoryError({
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        reason: "busy",
      });
    }

    return yield* Effect.gen(function* () {
      const projectResults: Array<ProjectBuildMemoryProjectResult> = [];
      let totalProcessedThreads = 0;
      let totalUpdatedEntries = 0;
      let totalSkippedThreads = 0;
      let totalFailedThreads = 0;

      for (const project of targets) {
        const result = yield* Effect.result(buildProject(project));
        if (result._tag === "Failure") {
          if (input.projectId === undefined && result.failure.reason === "project-not-found")
            continue;
          return yield* result.failure;
        }
        projectResults.push(result.success);
        totalProcessedThreads += result.success.processedThreads;
        totalUpdatedEntries += result.success.updatedEntries;
        totalSkippedThreads += result.success.skippedThreads;
        totalFailedThreads += result.success.failedThreads;
      }

      return {
        projects: projectResults,
        totalProcessedThreads,
        totalUpdatedEntries,
        totalSkippedThreads,
        totalFailedThreads,
      };
    }).pipe(Effect.ensuring(releaseBackfill(input.projectId)));
  });

  return ProjectMemoryService.of({
    readMemory,
    syncThread,
    scheduleAfterRunCompleted,
    buildHistoricalMemory,
  });
});

export const layer = Layer.effect(ProjectMemoryService, make);
