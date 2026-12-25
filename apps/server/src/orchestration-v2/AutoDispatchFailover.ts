import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { autoDispatchUsageWindow } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  advertisedModel,
  knownOptions,
  modelCatalogSwitchedByOptions,
  providerConstraints,
} from "../provider/delegationModelSelection.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export const QUOTA_FAILOVER_CONTINUE_PROMPT =
  "Continue where you left off. The previous model hit its quota limit while working on this task in the same workspace, so commands or edits it started may already have taken effect. Before repeating any action that changes state, inspect the conversation history and workspace state to confirm what is already done.";

const PROBE_REFRESH_TIMEOUT = Duration.seconds(5);

function failoverChainRuns(
  runs: ReadonlyArray<OrchestrationV2Run>,
  source: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const chain: Array<OrchestrationV2Run> = [];
  const seen = new Set<RunId>();
  let current: OrchestrationV2Run | undefined = source;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    const previousId: RunId | undefined =
      current.quotaFailoverOfRunId ?? current.restartContinuationOfRunId;
    current = previousId === undefined ? undefined : runsById.get(previousId);
  }
  chain.reverse();
  return chain;
}

function hasFailoverWorkProgress(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly chainRunIds: ReadonlySet<RunId>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  if (input.runs.some((run) => run.status === "completed")) return true;
  return input.turnItems.some((item) => {
    if (item.runId === null || !input.chainRunIds.has(item.runId)) return false;
    // Only replay a prompt if the recorded turn contains no work the next model must preserve.
    switch (item.type) {
      case "user_message":
      case "system_notice":
      case "notification":
      case "error":
        return false;
      case "checkpoint":
        return item.files.length > 0;
      case "assistant_message":
        return item.text.trim().length > 0;
      default:
        return true;
    }
  });
}

const safeOptional = <A, E, R>(
  thunk: () => Effect.Effect<A, E, R>,
  fallback: A,
): Effect.Effect<A, never, R> =>
  Effect.suspend(thunk).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => Effect.succeed(fallback),
    ),
    Effect.orDie,
  );

const withWorkspaceModelsForCwds = (
  provider: ServerProvider,
  cwds: ReadonlyArray<string>,
): ServerProvider => {
  for (const cwd of cwds) {
    const models = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.models;
    if (models !== undefined) return { ...provider, models };
  }
  return provider;
};

const canonicalOptionsKey = (options: ReadonlyArray<ProviderOptionSelection> | undefined): string =>
  options === undefined || options.length === 0
    ? ""
    : JSON.stringify(
        options
          .toSorted((left, right) => left.id.localeCompare(right.id))
          .map((entry) => [entry.id, entry.value]),
      );

const candidateDedupeKey = (
  instanceId: ProviderInstanceId,
  usageModel: string,
  catalogSwitchingOptions?: ReadonlyArray<ProviderOptionSelection> | undefined,
): string =>
  catalogSwitchingOptions === undefined
    ? `${instanceId}\0${usageModel}`
    : `${instanceId}\0${usageModel}\0${canonicalOptionsKey(catalogSwitchingOptions)}`;

const dedupeKeyWithProvider = (
  selection: ModelSelection,
  rawProvider: ServerProvider | undefined,
  cwds: ReadonlyArray<string>,
): string => {
  if (rawProvider === undefined) {
    return candidateDedupeKey(selection.instanceId, selection.model);
  }
  const provider = withWorkspaceModelsForCwds(rawProvider, cwds);
  const advertised = advertisedModel(provider, selection.model);
  const optionCatalogModel = modelCatalogSwitchedByOptions(
    provider,
    selection.model,
    selection.options,
  );
  return candidateDedupeKey(
    selection.instanceId,
    advertised?.slug ?? selection.model,
    optionCatalogModel !== undefined ? selection.options : undefined,
  );
};

const evaluateCandidateOnProvider = (
  rawProvider: ServerProvider,
  candidate: ModelSelection,
  cwds: ReadonlyArray<string>,
) => {
  const provider = withWorkspaceModelsForCwds(rawProvider, cwds);
  if (providerConstraints(provider, true).length > 0) {
    return undefined;
  }
  const advertised = advertisedModel(provider, candidate.model);
  const optionCatalogModel = modelCatalogSwitchedByOptions(
    provider,
    candidate.model,
    candidate.options,
  );
  if (provider.models.length > 0 && advertised === undefined && optionCatalogModel === undefined) {
    return undefined;
  }
  const usageModel = advertised?.slug ?? candidate.model;
  const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
  const normalizedOptions = knownOptions(
    withLegacyUltracodeEffort(descriptors, candidate.options),
    descriptors,
  );
  const modelSelection: ModelSelection = {
    instanceId: candidate.instanceId,
    model: candidate.model,
    ...(normalizedOptions === undefined ? {} : { options: normalizedOptions }),
  };
  return {
    provider,
    modelSelection,
    usageModel,
    dedupeKey: candidateDedupeKey(
      candidate.instanceId,
      usageModel,
      optionCatalogModel !== undefined ? normalizedOptions : undefined,
    ),
  };
};

const workspaceCwdsForThread = Effect.fn("AutoDispatchFailover.workspaceCwdsForThread")(function* (
  thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
) {
  const cwds: Array<string> = [];
  if (thread.worktreePath !== null && thread.worktreePath.length > 0) {
    cwds.push(thread.worktreePath);
  }
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  let workspaceRoot: string | undefined;
  if (Option.isSome(projectStore)) {
    workspaceRoot = Option.getOrUndefined(
      yield* safeOptional(() => projectStore.value.get(thread.projectId), Option.none()),
    )?.workspaceRoot;
  }
  if (workspaceRoot === undefined && Option.isSome(projectService)) {
    workspaceRoot = Option.getOrUndefined(
      yield* safeOptional(() => projectService.value.getById(thread.projectId), Option.none()),
    )?.workspaceRoot;
  }
  if (workspaceRoot !== undefined && workspaceRoot.length > 0 && !cwds.includes(workspaceRoot)) {
    cwds.push(workspaceRoot);
  }
  return cwds;
});

const mergeProviderSnapshots = (
  machineSnapshot: ServerProvider | undefined,
  registrySnapshot: ServerProvider | undefined,
): ServerProvider | undefined => {
  if (machineSnapshot === undefined) return registrySnapshot;
  if (
    machineSnapshot.workspaceSnapshots !== undefined ||
    registrySnapshot?.workspaceSnapshots === undefined
  ) {
    return machineSnapshot;
  }
  return {
    ...machineSnapshot,
    workspaceSnapshots: registrySnapshot.workspaceSnapshots,
  };
};

const confirmQuotaExhausted = Effect.fn("AutoDispatchFailover.confirmQuotaExhausted")(function* (
  source: OrchestrationV2Run,
  failure: {
    readonly class: string;
    readonly quotaExhausted?: boolean | undefined;
  },
  nowMs: number,
  cwds: ReadonlyArray<string>,
  registryProviders: ReadonlyArray<ServerProvider>,
) {
  if (failure.class !== "usage_limit") return false;
  if (failure.quotaExhausted === true) return true;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instance = yield* safeOptional(
    () => instances.getInstance(source.providerInstanceId),
    undefined,
  );
  const registrySnapshot = registryProviders.find(
    (entry) => entry.instanceId === source.providerInstanceId,
  );
  const readMergedSnapshot = Effect.gen(function* () {
    const machineSnapshot =
      instance === undefined
        ? undefined
        : yield* safeOptional(() => instance.snapshot.getSnapshot, undefined);
    const merged = mergeProviderSnapshots(machineSnapshot, registrySnapshot);
    return merged === undefined ? undefined : withWorkspaceModelsForCwds(merged, cwds);
  });
  const initialSnapshot = yield* readMergedSnapshot;
  if (initialSnapshot === undefined) return false;
  const initialModel =
    advertisedModel(initialSnapshot, source.modelSelection.model)?.slug ??
    source.modelSelection.model;
  if (autoDispatchUsageWindow(initialSnapshot, nowMs, initialModel, 0) !== undefined) {
    return true;
  }
  if (instance?.snapshot.refreshUsage === undefined) return false;
  yield* instance.snapshot
    .refreshUsage({ fresh: true })
    .pipe(Effect.timeout(PROBE_REFRESH_TIMEOUT), Effect.ignoreCause({ log: true }));
  const refreshedSnapshot = yield* readMergedSnapshot;
  if (refreshedSnapshot === undefined) return false;
  const refreshedModel =
    advertisedModel(refreshedSnapshot, source.modelSelection.model)?.slug ??
    source.modelSelection.model;
  return autoDispatchUsageWindow(refreshedSnapshot, nowMs, refreshedModel, 0) !== undefined;
});

const parentTaskAborted = Effect.fn("AutoDispatchFailover.parentTaskAborted")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "forkedFrom">,
  source: Pick<OrchestrationV2Run, "delegatedTaskId">,
) {
  const parentThreadId = thread.lineage.parentThreadId;
  const taskId: NodeId | undefined =
    source.delegatedTaskId ??
    (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
  if (
    thread.lineage.relationshipToParent !== "subagent" ||
    parentThreadId === null ||
    taskId === undefined
  ) {
    return false;
  }
  const parent = yield* threads.getThreadRecords(parentThreadId, ["subagents"], {
    subagentIds: [taskId],
  });
  if (
    parent.thread.archivedAt !== null ||
    parent.thread.deletedAt !== null ||
    parent.thread.settledOverride === "settled"
  ) {
    return true;
  }
  const task = parent.subagents.find((candidate) => candidate.id === taskId);
  return (
    task === undefined ||
    task.cancelledRunId !== undefined ||
    task.result !== null ||
    task.completionDelivery?.state === "disposed"
  );
});

export const continueAfterQuotaExhaustion = Effect.fn(
  "AutoDispatchFailover.continueAfterQuotaExhaustion",
)(
  function* (input: { readonly threadId: ThreadId; readonly sourceRunId: RunId }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
    const messageId = MessageId.make(`message:auto-dispatch-failover:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "runs", "runtimeRequests", "turnItems"],
      { messageIds: [messageId], turnItemRunIds: [input.sourceRunId] },
    );
    const { thread } = projection;
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled"
    ) {
      return;
    }
    if (
      projection.messages.some((message) => message.id === messageId) ||
      projection.runs.some((run) => run.quotaFailoverOfRunId === input.sourceRunId)
    ) {
      return;
    }
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (source === undefined || source.status !== "failed") return;
    const fallback = source.autoDispatchFallback;
    if (fallback === undefined || fallback.remaining.length === 0) return;
    if (projection.runtimeRequests.some((request) => request.status === "pending")) return;
    if (
      projection.runs.some(
        (run) =>
          run.id !== source.id &&
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          runRanAfter(run, source),
      )
    ) {
      return;
    }
    if (yield* restartStopRequested(threads.getThreadRecords, thread, source)) return;
    if (yield* parentTaskAborted(threads, thread, source)) return;

    const failure = latestRootProviderFailure(source, projection.turnItems);
    if (failure === null) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const cwds = yield* workspaceCwdsForThread(thread);
    let registryProviders: ReadonlyArray<ServerProvider> = Option.isSome(providerRegistry)
      ? yield* safeOptional(() => providerRegistry.value.getProviders, [])
      : [];
    const liveInstances = yield* safeOptional(() => instances.listInstances, []);
    const hasProviderInventory = registryProviders.length > 0 || liveInstances.length > 0;

    const confirmed = yield* confirmQuotaExhausted(source, failure, nowMs, cwds, registryProviders);
    if (!confirmed) return;

    const snapshotByInstance = new Map<ProviderInstanceId, ServerProvider | undefined>();
    const loadProviderSnapshot = Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      forceReload = false,
    ) {
      if (!forceReload && snapshotByInstance.has(instanceId)) {
        return snapshotByInstance.get(instanceId);
      }
      const instance = yield* safeOptional(() => instances.getInstance(instanceId), undefined);
      const machineSnapshot =
        instance === undefined
          ? undefined
          : yield* safeOptional(() => instance.snapshot.getSnapshot, undefined);
      const registrySnapshot = registryProviders.find((entry) => entry.instanceId === instanceId);
      const merged = mergeProviderSnapshots(machineSnapshot, registrySnapshot);
      snapshotByInstance.set(instanceId, merged);
      return merged;
    });

    const chainRuns = failoverChainRuns(projection.runs, source);
    const chainRunIds = new Set(chainRuns.map((run) => run.id));
    const originRun = chainRuns[0] ?? source;
    const triedKeys = new Set<string>();
    for (const run of chainRuns) {
      const provider = yield* loadProviderSnapshot(run.modelSelection.instanceId);
      triedKeys.add(dedupeKeyWithProvider(run.modelSelection, provider, cwds));
      triedKeys.add(candidateDedupeKey(run.modelSelection.instanceId, run.modelSelection.model));
    }

    const chainRecords = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "turnItems"],
      {
        messageIds: [originRun.userMessageId],
        turnItemRunIds: [...chainRunIds],
      },
    );
    const originMessage = chainRecords.messages.find(
      (message) => message.id === originRun.userMessageId,
    );
    const hadProgress = hasFailoverWorkProgress({
      runs: projection.runs,
      chainRunIds,
      turnItems: chainRecords.turnItems,
    });
    const settings = yield* serverSettings.getSettings;
    const allowCredits =
      fallback.allowCredits === true &&
      resolveProjectSettings(settings, thread.projectId).settings.autoDispatchAllowCredits;

    for (let index = 0; index < fallback.remaining.length; index++) {
      const candidate = fallback.remaining[index]!;
      if (
        !resolveProjectProviderInstanceEnabled(settings, thread.projectId, candidate.instanceId)
      ) {
        continue;
      }
      const adapter = yield* Effect.option(providerAdapters.get(candidate.instanceId));
      if (Option.isNone(adapter)) continue;

      let rawSnapshot = yield* loadProviderSnapshot(candidate.instanceId);
      let resolvedSelection = candidate;
      let dedupeKey = candidateDedupeKey(candidate.instanceId, candidate.model);

      if (rawSnapshot === undefined && hasProviderInventory) {
        continue;
      }
      if (rawSnapshot !== undefined) {
        let evaluated = evaluateCandidateOnProvider(rawSnapshot, candidate, cwds);
        if (evaluated === undefined) {
          // Recheck once against fresh provider/workspace state, mirroring first-candidate resolution.
          if (Option.isSome(providerRegistry)) {
            const refreshed = yield* safeOptional(
              () =>
                providerRegistry.value
                  .refreshInstance(candidate.instanceId)
                  .pipe(Effect.timeout(PROBE_REFRESH_TIMEOUT)),
              undefined,
            );
            if (refreshed !== undefined) {
              registryProviders = refreshed;
            }
            const primaryCwd = cwds[0];
            if (primaryCwd !== undefined) {
              const scanCwd = Option.isSome(projectService)
                ? yield* safeOptional(
                    () => projectService.value.workspaceScanDirectory(primaryCwd),
                    primaryCwd,
                  )
                : primaryCwd;
              const scanned = yield* safeOptional(
                () =>
                  providerRegistry.value
                    .refreshWorkspaceSnapshot({
                      instanceId: candidate.instanceId,
                      cwd: primaryCwd,
                      scanCwd,
                    })
                    .pipe(Effect.timeout(PROBE_REFRESH_TIMEOUT)),
                undefined,
              );
              if (scanned !== undefined) {
                registryProviders = scanned;
              }
            }
            rawSnapshot = yield* loadProviderSnapshot(candidate.instanceId, true);
            if (rawSnapshot !== undefined) {
              evaluated = evaluateCandidateOnProvider(rawSnapshot, candidate, cwds);
            }
          } else if (cwds[0] !== undefined) {
            const instance = yield* safeOptional(
              () => instances.getInstance(candidate.instanceId),
              undefined,
            );
            const snapshotForCwd = instance?.snapshotForCwd;
            if (snapshotForCwd !== undefined) {
              const primaryCwd = cwds[0];
              const scoped = yield* safeOptional(
                () => snapshotForCwd(primaryCwd).pipe(Effect.timeout(PROBE_REFRESH_TIMEOUT)),
                undefined,
              );
              if (scoped !== undefined) {
                rawSnapshot =
                  scoped.workspaceModels === undefined
                    ? scoped
                    : { ...scoped, models: scoped.workspaceModels };
                snapshotByInstance.set(candidate.instanceId, rawSnapshot);
                evaluated = evaluateCandidateOnProvider(rawSnapshot, candidate, cwds);
              }
            }
          }
        }
        if (evaluated === undefined) continue;
        const supportedModes = evaluated.provider.supportedRuntimeModes;
        if (supportedModes?.length && !supportedModes.includes(thread.runtimeMode)) continue;
        dedupeKey = evaluated.dedupeKey;
        if (triedKeys.has(dedupeKey)) continue;
        triedKeys.add(dedupeKey);
        if (
          autoDispatchUsageWindow(
            evaluated.provider,
            nowMs,
            evaluated.usageModel,
            fallback.minRemainingPercent,
            allowCredits,
          ) !== undefined
        ) {
          continue;
        }
        resolvedSelection = evaluated.modelSelection;
      } else {
        if (triedKeys.has(dedupeKey)) continue;
        triedKeys.add(dedupeKey);
      }

      const seenRemaining = new Set<string>(triedKeys);
      const remainingAfter: Array<ModelSelection> = [];
      for (const next of fallback.remaining.slice(index + 1)) {
        const nextProvider = yield* loadProviderSnapshot(next.instanceId);
        const nextKey = dedupeKeyWithProvider(next, nextProvider, cwds);
        if (seenRemaining.has(nextKey)) continue;
        seenRemaining.add(nextKey);
        remainingAfter.push(next);
      }

      const replayOriginal = !hadProgress && originMessage !== undefined;
      const text = replayOriginal ? originMessage.text : QUOTA_FAILOVER_CONTINUE_PROMPT;
      const attachments = replayOriginal ? originMessage.attachments : [];
      const dispatched = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(
            `command:auto-dispatch-failover:${input.sourceRunId}:candidate:${index}`,
          ),
          threadId: input.threadId,
          messageId,
          text,
          attachments,
          modelSelection: resolvedSelection,
          ...(replayOriginal ? { freshContext: true } : {}),
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: `Switched to ${resolvedSelection.model} after quota exhaustion`,
            detail: text,
          },
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
          quotaFailoverOfRunId: input.sourceRunId,
          autoDispatchFallback: {
            remaining: remainingAfter,
            minRemainingPercent: fallback.minRemainingPercent,
            ...(allowCredits ? { allowCredits: true } : {}),
          },
        })
        .pipe(
          Effect.as(true),
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.auto-dispatch-failover.candidate-disabled", {
                threadId: input.threadId,
                sourceRunId: input.sourceRunId,
                candidateIndex: index,
                instanceId: error.instanceId,
              }).pipe(Effect.as(false)),
            OrchestratorRuntimeModeAboveCeilingError: () =>
              Effect.logInfo("orchestration-v2.auto-dispatch-failover.candidate-above-ceiling", {
                threadId: input.threadId,
                sourceRunId: input.sourceRunId,
                candidateIndex: index,
                instanceId: candidate.instanceId,
              }).pipe(Effect.as(false)),
            OrchestratorProviderAdapterError: () =>
              Effect.logInfo("orchestration-v2.auto-dispatch-failover.candidate-adapter-error", {
                threadId: input.threadId,
                sourceRunId: input.sourceRunId,
                candidateIndex: index,
                instanceId: candidate.instanceId,
              }).pipe(Effect.as(false)),
            OrchestratorDispatchError: () =>
              Effect.logInfo("orchestration-v2.auto-dispatch-failover.candidate-rejected", {
                threadId: input.threadId,
                sourceRunId: input.sourceRunId,
                candidateIndex: index,
                instanceId: candidate.instanceId,
              }).pipe(Effect.as(false)),
          }),
        );
      if (dispatched) return;
    }
  },
  // Declined or exhausted failovers still owe parent results; newly started runs keep it open.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId });
        }),
      ),
    ),
);
