import {
  PlanId,
  RuntimeRequestId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderInstanceId,
  type ProviderSetupError,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { withAgentDeviceEnvironment } from "@t3tools/provider-core/server/mcpSession";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { buildSelectOptionDescriptor } from "@t3tools/provider-core/server/snapshotProbe";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { GLM_ZCODE_DRIVER_KIND as driver } from "../settings.ts";
import {
  accountProviderIdForFamily,
  staticProviderIdForFamily,
  object,
  stringValue,
  type GlmZcodeCredential,
} from "./credentials.ts";
import type { GlmZcodePatManager } from "./pat.ts";
import {
  buildPlanApprovalReply,
  buildUserInputAcceptReply,
  isPlanApprovalRequest,
  isZCodeModelOptionListComplete,
  spawnZCodeAppServerConnection,
  ZCodeFileDiffDisplay,
  ZCodeRpcError,
  type ZCodeAppServerConnection,
  type ZCodeErrorDetail,
  type ZCodeModelOption,
  type ZCodeModelSelection,
  type ZCodePermissionReply,
  type ZCodePermissionRequestParams,
  type ZCodeProtocolId,
  type ZCodeReverseRequestHandlers,
  type ZCodeSessionEvent,
  type ZCodeSessionSnapshot,
  type ZCodeToolUpdatedPayload,
  type ZCodeTurnCompletedPayload,
  type ZCodeUserInputReply,
  type ZCodeUserInputRequestParams,
} from "./protocol.ts";
import { fallbackGlmZcodeModels, type ResolvedGlmZcodeRuntime } from "./runtime.ts";
import { parseGlmZcodeQuotaFailure } from "./usageLimits.ts";

const GlmZcodeProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: true,
    // ZCode session/fork reverts workspace files for checkpoints after an earlier fork point.
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  // session/resume restores a conversation. The legacy protocol has no command to continue a stopped turn.
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface GlmZcodeAdapterHooks {
  readonly prepareProcess: Effect.Effect<
    {
      runtime: ResolvedGlmZcodeRuntime | undefined;
      auth: GlmZcodeCredential | undefined;
      env: NodeJS.ProcessEnv;
    },
    ProviderSetupError
  >;
  readonly patManager: Pick<GlmZcodePatManager, "resolve">;
  readonly onCatalogUpdated: (models: readonly ServerProviderModel[]) => Effect.Effect<void>;
  readonly onTurnCompleted: Effect.Effect<void>;
  readonly onAuthRequired: Effect.Effect<void>;
  readonly getResetAt: () => string | undefined;
  readonly getLimits?: () => ServerProviderUsageLimits | undefined;
  readonly refreshLimits?: Effect.Effect<ServerProviderUsageLimits | undefined>;
}
export interface GlmZcodeAdapterTestHooks {
  readonly connectionFactory?: typeof spawnZCodeAppServerConnection;
}

const protocolError = (detail: string, cause?: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail, cause });
const ref = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
const permissionModeFor = (
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): "build" | "edit" | "yolo" => {
  switch (policy.runtimeMode) {
    case "auto-accept-edits":
      return "edit";
    case "full-access":
      return "yolo";
    default:
      return "build";
  }
};
function previewDelta(previous: string, next: string): string {
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  const maxOverlap = Math.min(previous.length, next.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    if (previous.endsWith(next.slice(0, overlap))) return next.slice(overlap);
  }
  return next;
}
function availableModels(rows: readonly ZCodeModelOption[]): ServerProviderModel[] {
  return rows.map((row, index) => ({
    slug: row.ref.modelId,
    name: row.label,
    isDefault: index === 0,
    isCustom: false,
    capabilities: {
      optionDescriptors: row.reasoning?.levels.length
        ? [
            buildSelectOptionDescriptor({
              id: "reasoningLevel",
              label: "Reasoning level",
              options: row.reasoning.levels.map((level) => ({
                ...level,
                isDefault: level.value === row.reasoning?.defaultLevel,
              })),
            }),
          ]
        : [],
    },
  }));
}
function selectModel(
  selection: ModelSelection,
  models: readonly ServerProviderModel[],
  providerId: string,
) {
  const requested = selection.model.trim();
  const selectable = models.filter((row) => row.slug.toLowerCase() !== "default");
  const modelId =
    requested && requested.toLowerCase() !== "default"
      ? requested
      : ((selectable.find((row) => row.isDefault) ?? selectable[0])?.slug ?? "GLM-5.3");
  const descriptor = (
    models.find((row) => row.slug === modelId) ??
    fallbackGlmZcodeModels.find((row) => row.slug === modelId)
  )?.capabilities?.optionDescriptors?.find((d) => d.id === "reasoningLevel");
  const level = getModelSelectionStringOptionValue(selection, "reasoningLevel")?.trim();
  const choices = descriptor?.type === "select" ? descriptor : undefined;
  const reasoningLevel =
    level && (!choices || choices.options.some((o) => o.id === level))
      ? level
      : (choices?.currentValue ?? choices?.options[0]?.id ?? "high");
  return { providerId, modelId, options: { reasoningLevel } };
}
const isFileTool = (name: string) =>
  /^(?:edit|write|multiedit|apply_?patch|notebookedit)$/i.test(name);
const isShellTool = (name: string) => /^(?:bash|shell|powershell|terminal)$/i.test(name);
const isFileDiff = Schema.is(ZCodeFileDiffDisplay);
const isRpcError = Schema.is(ZCodeRpcError);
const encodeId = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);
type TurnInput = ProviderAdapter.ProviderAdapterV2TurnInput;
type Runtime = ProviderAdapter.ProviderAdapterV2SessionRuntime;
type Answer = ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput;
type StreamItem = Extract<OrchestrationV2TurnItem, { type: "assistant_message" | "reasoning" }>;
type WireReply = ZCodePermissionReply | ZCodeUserInputReply;
type Pending = {
  protocolId: ZCodeProtocolId;
  request: OrchestrationV2RuntimeRequest;
  item: OrchestrationV2TurnItem;
  node: OrchestrationV2ExecutionNode;
  reply: (answer: Answer) => WireReply;
};
interface Turn {
  input: TurnInput;
  entity: OrchestrationV2ProviderTurn;
  sending: boolean;
  dispatched: boolean;
  started: boolean;
  stopRequested: boolean;
  stopSent: boolean;
  nextOrdinal: number;
  streams: Map<string, StreamItem>;
  tools: Map<
    string,
    Extract<OrchestrationV2TurnItem, { type: "file_change" | "command_execution" | "dynamic_tool" }>
  >;
  inputs: Map<string, unknown>;
  previews: Map<string, string>;
  pending: Map<RuntimeRequestId, Pending>;
  answered: Map<string, WireReply>;
}
function tokenUsage(payload: ZCodeTurnCompletedPayload, at: DateTime.Utc) {
  const usage = object(payload.usage);
  const count = (key: string) => {
    const n = usage[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  return {
    usedTokens: count("totalTokens") ?? payload.tokenCount,
    updatedAt: DateTime.formatIso(at),
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cachedInputTokens: count("cacheReadTokens"),
    reasoningOutputTokens: count("reasoningTokens"),
  };
}

export const makeGlmZcodeAdapterV2 = Effect.fn("GlmZcode.makeAdapterV2")(function* (
  options: {
    instanceId: ProviderInstanceId;
    hooks: GlmZcodeAdapterHooks;
  } & GlmZcodeAdapterTestHooks,
) {
  const { instanceId, hooks } = options;
  const ids = (yield* IdAllocatorV2).derive;
  const host = yield* ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions);
  const clock = yield* Clock.Clock;
  const now = () => DateTime.makeUnsafe(clock.currentTimeMillisUnsafe());
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("GlmZcode.getCapabilities")(() =>
      Effect.succeed(GlmZcodeProviderCapabilitiesV2),
    ),
    planSelectionTransition: Effect.fn("GlmZcode.planSelectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("GlmZcode.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const { providerSessionId } = input;
      const openError = (cause: unknown, login = false) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause,
          ...(login ? { requiresSignIn: true } : {}),
        });
      const { auth, runtime, env } = yield* hooks.prepareProcess.pipe(
        Effect.catch((cause) => {
          const login = cause.operation === "session" && cause.detail.startsWith("Sign in");
          return (login ? hooks.onAuthRequired : Effect.void).pipe(
            Effect.andThen(Effect.fail(openError(cause, login))),
          );
        }),
      );
      if (!runtime) return yield* openError("Install ZCode Desktop or set its binary path.");
      if (!auth) {
        yield* hooks.onAuthRequired;
        return yield* openError("Sign in or configure a Coding Plan API key.", true);
      }
      const cwd = yield* fs
        .realPath(input.runtimePolicy.cwd ?? host.paths.cwd)
        .pipe(Effect.mapError(openError));
      const workspace = { workspacePath: cwd, workspaceKey: cwd };
      const initialMcp = Option.isSome(mcpSessions)
        ? yield* mcpSessions.value.read(input.threadId)
        : undefined;
      const serversFor = (mcp: typeof initialMcp) =>
        mcp
          ? [
              {
                name: "sunbringer",
                type: "http" as const,
                url: mcp.endpoint,
                scope: "workspace" as const,
                isolation: "session" as const,
                headers: [{ name: "Authorization", value: mcp.authorizationHeader }],
              },
            ]
          : [];
      const providerId =
        auth.mode === "oauth"
          ? accountProviderIdForFamily(auth.family)
          : staticProviderIdForFamily(auth.family);
      const scope = yield* Effect.scope;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offerUnsafe(events, event);
      const emitItem = (turnItem: OrchestrationV2TurnItem) =>
        emit({ type: "turn_item.updated", driver, turnItem });
      let models = runtime.models.length ? runtime.models : fallbackGlmZcodeModels;
      let catalogRows: readonly ZCodeModelOption[] = [];
      let session: OrchestrationV2ProviderSession = {
        id: providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "starting",
        cwd,
        startupPhase: "launch",
        model: selectModel(input.modelSelection, models, providerId).modelId,
        capabilities: GlmZcodeProviderCapabilitiesV2,
        createdAt: now(),
        updatedAt: now(),
        lastError: null,
      };
      const updateSession = (status: OrchestrationV2ProviderSession["status"], phase?: string) => {
        if (session.status === status && session.startupPhase === phase) return;
        const { startupPhase: _previous, ...rest } = session;
        session = { ...rest, status, ...(phase ? { startupPhase: phase } : {}), updatedAt: now() };
        emit({ type: "provider_session.updated", driver, providerSession: session });
      };
      let loaded: OrchestrationV2ProviderThread | undefined;
      let active: Turn | undefined;
      let currentModel: ZCodeModelSelection | undefined;
      let currentLevel: string | undefined;
      let lastMessageId: string | undefined;
      let cursor = -1;
      let exited = false;

      const lifecycleLock = yield* Semaphore.make(1);
      const turnUpdated = (t: Turn) =>
        emit({
          type: "provider_turn.updated",
          driver,
          threadId: t.input.threadId,
          providerTurn: t.entity,
        });
      const base = (
        turn: Turn,
        key: string,
        nativeId: string | undefined,
        title: string | null,
        previous?: Pick<OrchestrationV2TurnItem, "ordinal" | "startedAt">,
      ) => {
        const at = now();
        return {
          id: ids.turnItemFromProviderItem({
            driver,
            nativeItemId: encodeId([turn.entity.id, key]),
          }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: turn.input.rootNodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.entity.id,
          parentItemId: null,
          nativeItemRef: nativeId ? ref(nativeId) : null,
          ordinal: previous?.ordinal ?? turn.nextOrdinal++,
          title,
          startedAt: previous?.startedAt ?? at,
          updatedAt: at,
          completedAt: null,
          status: "running" as const,
        };
      };
      const publishStream = (t: Turn, key: string, item: StreamItem) => {
        t.streams.set(key, item);
        if (item.type === "assistant_message")
          emit({
            type: "message.updated",
            driver,
            message: {
              id: item.messageId,
              threadId: t.input.threadId,
              runId: t.input.runId,
              nodeId: t.input.rootNodeId,
              createdBy: "agent",
              creationSource: "provider",
              role: "assistant",
              text: item.text,
              streaming: item.streaming,
              attachments: [],
              createdAt: item.startedAt ?? item.updatedAt,
              updatedAt: item.updatedAt,
            },
          });
        emitItem(item);
      };
      const append = (
        t: Turn,
        kind: "assistant_message" | "reasoning",
        delta: string,
        messageId?: string,
        partId?: string,
      ) => {
        if (!delta) return;
        const key = encodeId([kind, messageId ?? null, partId ?? null]);
        const prev = t.streams.get(key);
        const common = prev ?? base(t, key, partId ?? messageId, null);
        const fields = {
          ...common,
          updatedAt: now(),
          text: (prev?.text ?? "") + delta,
          streaming: true,
        };
        publishStream(
          t,
          key,
          kind === "reasoning"
            ? { ...fields, type: kind }
            : {
                ...fields,
                type: kind,
                messageId: ids.messageFromProviderItem({ driver, nativeItemId: common.id }),
              },
        );
      };
      const updateTool = (t: Turn, p: ZCodeToolUpdatedPayload) => {
        if (p.kind === "batch" || p.kind === "raw" || p.source === "subagent" || p.childSessionId)
          return;
        const previous = t.tools.get(p.toolCallId);
        if (previous?.completedAt) return;
        const name = p.toolName ?? previous?.title ?? "Tool";
        const args =
          p.kind === "scheduled" && p.input !== undefined ? p.input : t.inputs.get(p.toolCallId);
        if (p.kind === "scheduled" && args !== undefined) t.inputs.set(p.toolCallId, args);
        const at = now();
        const done = p.kind === "result" || p.kind === "error";
        const failed = p.kind === "error" || (p.kind === "result" && p.result.success === false);
        const common = {
          ...base(t, "tool:" + p.toolCallId, p.toolCallId, name, previous),
          updatedAt: at,
          completedAt: done ? at : null,
          status: failed
            ? ("failed" as const)
            : done
              ? ("completed" as const)
              : p.kind === "scheduled"
                ? ("pending" as const)
                : ("running" as const),
        };
        const result = p.kind === "result" ? p.result : undefined;
        const display = result?.display;
        const output =
          p.kind === "error"
            ? p.error.message
            : (stringValue(result?.content) ?? stringValue(object(result?.error).message));
        let item: NonNullable<typeof previous>;
        if (isFileDiff(display) && display.filePath.trim()) {
          const diffStr = display.structuredPatch
            .map(
              (h) =>
                `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}`,
            )
            .join("\n");
          item = {
            ...common,
            type: "file_change",
            fileName: display.filePath,
            additions: display.additions,
            deletions: display.deletions,
            diffStr: display.truncated ? diffStr + "\n… (diff truncated by ZCode)" : diffStr,
          };
        } else if (isShellTool(name)) {
          const last = t.previews.get(p.toolCallId) ?? "";
          const preview =
            p.kind === "progress"
              ? p.outputPreview?.fullText ||
                p.outputPreview?.text ||
                [p.stdoutTail, p.stderrTail].filter(Boolean).join("\n")
              : undefined;
          if (preview && preview !== last) {
            const chunk = previewDelta(last, preview);
            if (chunk)
              emit({
                type: "command_output.delta",
                driver,
                threadId: t.input.threadId,
                itemId: common.id,
                chunk,
              });
            t.previews.set(p.toolCallId, preview);
          }
          item = {
            ...common,
            type: "command_execution",
            input: stringValue(object(args).command) ?? name,
            output: output ?? preview ?? last,
          };
        } else {
          item = {
            ...common,
            type: "dynamic_tool",
            toolName: name,
            input: args ?? null,
            ...(result ? { output: result } : output ? { output } : {}),
          };
        }
        t.tools.set(p.toolCallId, item);
        emitItem(item);
      };
      const settleRequest = (
        t: Turn,
        p: Pending,
        status: "resolved" | "expired",
        answer?: Answer,
      ) => {
        if (!t.pending.delete(p.request.id)) return;
        const at = now();
        const outcome =
          status === "expired" || answer?.decision === "decline" || answer?.decision === "cancel"
            ? "cancelled"
            : "completed";
        emit({
          type: "runtime_request.updated",
          driver,
          threadId: t.input.threadId,
          runtimeRequest: {
            ...p.request,
            status,
            resolvedAt: at,
            decision: answer?.decision,
            feedback: answer?.feedback,
            answers: answer?.answers,
          },
        });
        emit({
          type: "node.updated",
          driver,
          node: { ...p.node, status: outcome, completedAt: at },
        });
        emitItem({ ...p.item, status: outcome, completedAt: at, updatedAt: at });
      };
      const openRequest = (
        t: Turn,
        nativeId: string,
        protocolId: ZCodeProtocolId,
        kind: OrchestrationV2RuntimeRequest["kind"],
        title: string,
        card:
          | { questions: readonly OrchestrationV2UserInputQuestion[] }
          | {
              requestKind: ProviderApprovalKind;
              prompt: string;
              options: readonly ProviderApprovalOption[];
              supportsFeedback?: boolean;
            },
        reply: Pending["reply"],
      ) => {
        const id = RuntimeRequestId.make(encodeId([t.entity.id, nativeId]));
        const previous = t.pending.get(id);
        if (previous) {
          previous.protocolId = protocolId;
          return;
        }
        const nodeId = ids.approvalNode({ requestId: id });
        const request: OrchestrationV2RuntimeRequest = {
          id,
          nodeId,
          providerTurnId: t.entity.id,
          nativeRequestRef: ref(nativeId),
          kind,
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId,
            ...("supportsFeedback" in card && card.supportsFeedback
              ? { supportsFeedback: true }
              : {}),
          },
          createdAt: now(),
          resolvedAt: null,
        };
        const common = {
          ...base(t, "request:" + nativeId, nativeId, title),
          id: ids.approvalTurnItem({ requestId: id }),
          nodeId,
          status: "waiting" as const,
          requestId: id,
        };
        const item: OrchestrationV2TurnItem =
          "questions" in card
            ? { ...common, type: "user_input_request", questions: card.questions }
            : {
                ...common,
                type: "approval_request",
                requestKind: card.requestKind,
                prompt: card.prompt,
                options: card.options,
              };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: t.input.threadId,
          runId: t.input.runId,
          rootNodeId: t.input.rootNodeId,
          parentNodeId: t.input.rootNodeId,
          kind: item.type,
          status: "waiting",
          countsForRun: false,
          providerThreadId: t.entity.providerThreadId,
          providerTurnId: t.entity.id,
          nativeItemRef: ref(nativeId),
          runtimeRequestId: id,
          checkpointScopeId: null,
          startedAt: request.createdAt,
          completedAt: null,
        };
        t.pending.set(id, { request, item, node, reply, protocolId });
        emit({
          type: "runtime_request.updated",
          driver,
          threadId: t.input.threadId,
          runtimeRequest: request,
        });
        emit({ type: "node.updated", driver, node });
        emitItem(item);
        updateSession("waiting");
      };
      const ownsRequest = (
        p: ZCodePermissionRequestParams | ZCodeUserInputRequestParams,
        t: Turn,
      ) => {
        if (!t.dispatched && !t.sending) return false;
        const sessionId = t.input.providerThread.nativeThreadRef?.nativeId;
        if (!sessionId) return false;
        if (p.origin) {
          return p.origin.parentSessionId === sessionId || p.sessionId === sessionId;
        }
        return (
          p.sessionId === sessionId &&
          (!p.turnId ||
            !t.entity.nativeTurnRef?.nativeId ||
            p.turnId === t.entity.nativeTurnRef.nativeId)
        );
      };
      const originPrefix = (p: { origin?: { agentType: string } }) =>
        p.origin ? `[${p.origin.agentType}] ` : "";
      const denied = (reason?: string) => ({
        decision: "deny" as const,
        reason: reason || "Declined.",
      });
      const handlers: ZCodeReverseRequestHandlers = {
        onRequestProviderRuntimeHeaders: Effect.fn("GlmZcode.runtimeHeaders")(function* (p) {
          if (
            auth.mode !== "oauth" ||
            p.providerId !== providerId ||
            p.modelSelection.providerId !== providerId ||
            (p.accountAccess &&
              (p.accountAccess.accountType !== auth.family ||
                p.accountAccess.mode !== "individual-coding-plan")) ||
            p.sessionId !== loaded?.nativeThreadRef?.nativeId
          )
            return {
              headersApplied: false as const,
              errorMessage: "No matching GLM ZCode account for this session.",
            };
          return yield* hooks.patManager
            .resolve(auth, {
              ...(p.expectedAccountScope ? { expectedAccountScope: p.expectedAccountScope } : {}),
              ...(p.rejectedProjectTokenFingerprint
                ? { rejectedProjectTokenFingerprint: p.rejectedProjectTokenFingerprint }
                : {}),
            })
            .pipe(
              Effect.map(({ apiKey, apiKeyId, accountScope }) => ({
                headersApplied: true as const,
                requestAuth: { apiKey, apiKeyId, accountScope },
              })),
              Effect.catch((error) => {
                if (
                  error.reason === "network" ||
                  error.reason === "timeout" ||
                  error.status === 429 ||
                  (error.status ?? 0) >= 500
                )
                  return Effect.fail({
                    code: -32033,
                    message:
                      error.reason === "timeout"
                        ? "project_token_timeout"
                        : "project_token_network_error",
                  });
                return (error.reason === "changed" ? Effect.void : hooks.onAuthRequired).pipe(
                  Effect.as({
                    headersApplied: false as const,
                    errorMessage: "GLM ZCode could not authorize this account. Sign in again.",
                  }),
                );
              }),
            );
        }),
        onRequestPermission: (p, protocolId) =>
          Effect.sync(() => {
            const t = active;
            if (!t || !ownsRequest(p, t)) return denied();
            const prior = t.answered.get(p.requestId);
            if (prior && "decision" in prior) return prior;
            const nativeOptions = new Map(p.options.map((o) => [o.optionId, o]));
            const byDecision = new Map<ProviderApprovalDecision, string>();
            let structured = false;
            for (const option of p.options) {
              const decision =
                option.response.decision === "deny"
                  ? "decline"
                  : option.kind === "allow_always"
                    ? "acceptAlways"
                    : option.kind === "allow_once" && option.response.decision === "allow"
                      ? "accept"
                      : undefined;
              if (!decision || byDecision.has(decision)) structured = true;
              else byDecision.set(decision, option.optionId);
            }
            const requestKind = isFileTool(p.toolName)
              ? "file-change"
              : isShellTool(p.toolName)
                ? "command"
                : "permission";
            if (structured) {
              const choices = p.options.map((o) => ({
                label: o.name,
                value: o.optionId,
                description: o.description || o.name,
              }));
              if (!p.options.some((o) => o.response.decision === "deny")) {
                let declineId = "decline";
                while (nativeOptions.has(declineId)) declineId += "-";
                choices.push({
                  label: "Decline",
                  value: declineId,
                  description: "Decline this request",
                });
              }
              const label = originPrefix(p);
              // Approval buttons carry a closed decision enum. A native choice list preserves arbitrary option IDs.
              openRequest(
                t,
                p.requestId,
                protocolId,
                "user_input",
                label + p.toolName,
                {
                  questions: [
                    {
                      id: p.requestId,
                      header: label + p.toolName,
                      question: label + (p.reason || p.toolName),
                      allowCustomAnswer: false,
                      options: choices,
                    },
                  ],
                },
                (answer) => {
                  const raw = answer.answers?.[p.requestId];
                  const value: unknown = Array.isArray(raw) ? raw[0] : raw;
                  if (
                    typeof value !== "string" ||
                    answer.decision === "decline" ||
                    answer.decision === "cancel"
                  )
                    return denied(answer.feedback);
                  return nativeOptions.get(value)?.response ?? denied();
                },
              );
            } else {
              const buttons: ProviderApprovalOption[] = Array.from(
                byDecision,
                ([decision, id]) => ({
                  decision,
                  label: nativeOptions.get(id)!.name,
                }),
              );
              if (!byDecision.has("decline"))
                buttons.push({ decision: "decline", label: "Decline" });
              const label = originPrefix(p);
              openRequest(
                t,
                p.requestId,
                protocolId,
                requestKind,
                label + p.toolName,
                { requestKind, options: buttons, prompt: label + p.reason },
                (answer) =>
                  nativeOptions.get(byDecision.get(answer.decision ?? "decline") ?? "")?.response ??
                  denied(answer.feedback),
              );
            }
            return null;
          }),
        onRequestUserInput: (p, protocolId) =>
          Effect.sync(() => {
            const t = active;
            if (!t || !ownsRequest(p, t)) return { action: "cancel" as const };
            const prior = t.answered.get(p.requestId);
            if (prior && "action" in prior) return prior;
            if (isPlanApprovalRequest(p)) {
              const markdown =
                stringValue(object(p.input).plan) ??
                stringValue(object(t.inputs.get(p.toolCallId ?? "")).plan);
              if (markdown) {
                const common = base(t, "plan:" + p.requestId, p.toolCallId, "Proposed plan");
                const planId = PlanId.make(common.id);
                emit({
                  type: "plan.updated",
                  driver,
                  plan: {
                    id: planId,
                    threadId: t.input.threadId,
                    runId: t.input.runId,
                    nodeId: t.input.rootNodeId,
                    status: "active",
                    kind: "proposed_plan",
                    markdown,
                  },
                });
                emitItem({
                  ...common,
                  type: "proposed_plan",
                  planId,
                  markdown,
                  streaming: false,
                  status: "completed",
                  completedAt: now(),
                });
              }
              openRequest(
                t,
                p.requestId,
                protocolId,
                "permission",
                "Review implementation plan",
                {
                  requestKind: "permission",
                  prompt: p.prompt ?? "Review this implementation plan.",
                  supportsFeedback: true,
                  options: [
                    { decision: "accept", label: "Approve" },
                    { decision: "decline", label: "Decline" },
                  ],
                },
                (answer) =>
                  buildPlanApprovalReply(
                    answer.decision === "accept"
                      ? "approve"
                      : answer.decision === "decline" && answer.feedback?.trim()
                        ? "feedback"
                        : "decline",
                    answer.feedback,
                  ),
              );
            } else {
              const questions = (p.questions ?? []).map((q) => ({
                ...q,
                id: q.question,
                allowCustomAnswer: true,
                options: q.options.map((o) => ({ ...o, description: o.description || o.label })),
              }));
              openRequest(
                t,
                p.requestId,
                protocolId,
                "user_input",
                p.prompt ?? "Question",
                { questions },
                (answer) => {
                  if (answer.decision === "decline" || answer.decision === "cancel")
                    return { action: answer.decision };
                  const values: Record<string, string | readonly string[]> = Object.create(null);
                  for (const q of questions) {
                    const a = answer.answers?.[q.id];
                    if (typeof a === "string") values[q.id] = a;
                    else if (Array.isArray(a) && a.every((v) => typeof v === "string"))
                      values[q.id] = q.multiSelect ? a : (a[0] ?? "");
                  }
                  return buildUserInputAcceptReply(p, values);
                },
              );
            }
            return null;
          }),
      };
      const conn: ZCodeAppServerConnection = yield* (
        options.connectionFactory ?? spawnZCodeAppServerConnection
      )(
        {
          command: runtime.command,
          args: runtime.argsPrefix,
          cwd,
          env: withAgentDeviceEnvironment(env, initialMcp),
        },
        handlers,
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((c) => openError(c)),
      );
      if (auth.mode === "oauth") {
        const revision = auth.sessionRevision;
        const basedOnZCodeBuiltinRevision = runtime.basedOnZCodeBuiltinRevision;
        if (!basedOnZCodeBuiltinRevision)
          return yield* openError(
            "Set the ZCode binary path to an installation with its builtin provider catalog.",
          );
        const inactive = accountProviderIdForFamily(auth.family === "zai" ? "bigmodel" : "zai");
        const overlay = (entitled: boolean) => ({ access: { type: "zhipu-account", entitled } });
        const ack = yield* conn
          .updateAccountConfig({
            revision,
            basedOnZCodeBuiltinRevision,
            providers: { [providerId]: overlay(true), [inactive]: overlay(false) },
            states: {
              [providerId]: { availability: "available", entitled: true, current: true },
              [inactive]: {
                availability: "unavailable",
                entitled: false,
                current: false,
                unavailableReason: "not-authenticated",
              },
            },
          })
          .pipe(Effect.mapError((c) => openError(c)));
        if (ack.receivedRevision !== revision)
          return yield* openError("ZCode did not acknowledge the current account configuration.");
      }
      updateSession("ready");
      const finish = Effect.fnUntraced(function* (
        t: Turn,
        status: "completed" | "interrupted" | "failed",
        failure?: OrchestrationV2ProviderFailure,
        payload?: ZCodeTurnCompletedPayload,
        broken = false,
      ) {
        if (t !== active) return;
        active = undefined;
        if (broken) exited = true;
        const at = now();
        const messages = [...t.streams].filter(([, item]) => item.type === "assistant_message");
        if (payload?.response && messages.length === 0) {
          const key = "terminal-response";
          const common = base(t, key, undefined, null);
          t.streams.set(key, {
            ...common,
            type: "assistant_message",
            text: payload.response,
            streaming: false,
            messageId: ids.messageFromProviderItem({ driver, nativeItemId: common.id }),
          });
        } else if (payload?.response && messages.length) {
          const text = messages.map(([, item]) => item.text).join("");
          const last = messages.at(-1)!;
          if (payload.response !== text && payload.response !== last[1].text) {
            const preceding = messages
              .slice(0, -1)
              .map(([, item]) => item.text)
              .join("");
            t.streams.set(last[0], {
              ...last[1],
              text: payload.response.startsWith(preceding)
                ? payload.response.slice(preceding.length)
                : payload.response,
            });
          }
        }
        for (const [key, item] of t.streams)
          publishStream(t, key, {
            ...item,
            status: "completed",
            streaming: false,
            updatedAt: at,
            completedAt: at,
          });
        for (const item of t.tools.values())
          if (!item.completedAt)
            emitItem({
              ...item,
              status: status === "failed" ? "failed" : "interrupted",
              updatedAt: at,
              completedAt: at,
            });
        const pending = Array.from(t.pending.values());
        for (const p of pending) settleRequest(t, p, "expired");
        t.entity = {
          ...t.entity,
          status,
          completedAt: at,
          ...(!t.dispatched ? { promptDropped: true } : {}),
          ...(payload ? { tokenUsage: tokenUsage(payload, at) } : {}),
        };
        turnUpdated(t);
        if (loaded) {
          loaded = {
            ...loaded,
            status: broken ? "error" : "idle",
            updatedAt: at,
            nativeConversationHeadRef: t.entity.nativeTurnRef ?? loaded.nativeConversationHeadRef,
          };
          emit({ type: "provider_thread.updated", driver, providerThread: loaded });
        }
        updateSession(broken ? "error" : "ready");
        const common = {
          type: "turn.terminal" as const,
          driver,
          providerThreadId: t.entity.providerThreadId,
          providerTurnId: t.entity.id,
          runOrdinal: t.input.runOrdinal,
          threadDisposition: broken ? ("broken" as const) : ("reusable" as const),
          ...(!t.dispatched ? { promptDropped: true as const } : {}),
        };
        if (status === "failed")
          emit({
            ...common,
            status,
            failureItemOrdinal: t.nextOrdinal,
            failure:
              failure ??
              makeProviderFailure({
                class: "provider_error",
                message: "ZCode failed to complete the turn.",
              }),
          });
        else emit({ ...common, status, failure: null });
        if (!broken)
          for (const p of pending) {
            yield* conn
              .replyReverseRequest(
                p.protocolId,
                p.reply({ requestId: p.request.id, decision: "cancel" }),
              )
              .pipe(Effect.ignore);
          }
        yield* hooks.onTurnCompleted;
      });
      const classify = (e: ZCodeErrorDetail, cachedLimits?: ServerProviderUsageLimits) => {
        const code = e.attribution?.providerErrorCode ?? e.code;
        const message = e.underlyingErrorMessage || e.message;
        const q = parseGlmZcodeQuotaFailure({
          providerErrorCode: code,
          statusCode: e.attribution?.statusCode,
          message: [e.message, e.detail, e.underlyingErrorMessage, e.underlyingErrorDetail]
            .filter(Boolean)
            .join("\n"),
          cachedLimits,
          nowMs: clock.currentTimeMillisUnsafe(),
        });
        const authFailure =
          q.kind === "auth_failed" ||
          [e.type, code, e.attribution?.reason].some(
            (value) =>
              value &&
              /^(?:auth(?:entication)?[_-](?:failed|required|error)|unauthorized|invalid[_-]api[_-]key)$/i.test(
                value,
              ),
          );
        const failure = makeProviderFailure({
          code,
          message,
          class:
            q.isUsageLimit || (q.kind === "unknown" && e.attribution?.statusCode === 429)
              ? "usage_limit"
              : authFailure
                ? "permission_error"
                : q.kind === "context_exceeded"
                  ? "validation_error"
                  : "provider_error",
          quotaExhausted: q.quotaExhausted,
          resetAt: q.isUsageLimit ? (q.resetAt ?? hooks.getResetAt() ?? null) : null,
          retryable: e.attribution?.retryable ?? e.retryable ?? null,
        });
        return { authFailure, failure };
      };
      const stop = Effect.fn("GlmZcode.stop")(function* (t: Turn) {
        if (t.stopSent || !t.started || t !== active) return;
        t.stopSent = true;
        yield* conn.stopSession(t.input.providerThread.nativeThreadRef!.nativeId!).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              t.stopSent = false;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterInterruptError({
                driver,
                providerThreadId: t.entity.providerThreadId,
                providerTurnId: t.entity.id,
                cause,
              }),
          ),
        );
      });
      const onEvent = Effect.fnUntraced(function* (e: ZCodeSessionEvent) {
        if (e.sessionId !== loaded?.nativeThreadRef?.nativeId || e.seq <= cursor) return;
        cursor = e.seq;
        const t = active;
        if (
          !t ||
          (!t.dispatched && !t.sending) ||
          (e.turnId &&
            t.entity.nativeTurnRef?.nativeId &&
            t.entity.nativeTurnRef.nativeId !== e.turnId)
        )
          return;
        if (!t.started && e.turnId && e.turnId === loaded?.nativeConversationHeadRef?.nativeId)
          return;
        if (e.type === "turn.started" || e.type === "turn.completed" || e.type === "turn.failed") {
          if (e.payload?.inputId && e.payload.inputId !== t.input.message.messageId) return;
          if (e.turnId && !t.entity.nativeTurnRef)
            t.entity = { ...t.entity, nativeTurnRef: ref(e.turnId) };
        }
        switch (e.type) {
          case "turn.started":
            if (!e.turnId || t.started) return;
            t.started = true;
            if (e.payload?.messageId) lastMessageId = e.payload.messageId;
            t.entity = {
              ...t.entity,
              status: "running",
              nativeTurnRef: { ...ref(e.turnId), ordinal: e.payload?.turnNumber },
              startedAt: DateTime.makeUnsafe(e.timestamp),
            };
            loaded = {
              ...t.input.providerThread,
              status: "active",
              firstRunOrdinal: t.input.providerThread.firstRunOrdinal ?? t.input.runOrdinal,
              lastRunOrdinal: t.input.runOrdinal,
              updatedAt: now(),
            };
            emit({ type: "provider_thread.updated", driver, providerThread: loaded });
            updateSession(t.pending.size ? "waiting" : "running");
            turnUpdated(t);
            if (t.stopRequested)
              yield* stop(t).pipe(
                Effect.catch((cause) =>
                  finish(
                    t,
                    "failed",
                    makeProviderFailure({ cause, class: "transport_error" }),
                    undefined,
                    true,
                  ),
                ),
                Effect.forkIn(scope),
              );
            return;
          case "model.streaming": {
            const p = e.payload;
            if (!p) return;
            if (p.assistantMessageId) lastMessageId = p.assistantMessageId;
            if (session.status !== "waiting") updateSession("running");
            if (p.kind === "tool_call" && p.toolCallId) t.inputs.set(p.toolCallId, p.input);
            if (p.kind === "text_delta" || p.kind === "reasoning_delta")
              append(
                t,
                p.kind === "text_delta" ? "assistant_message" : "reasoning",
                p.delta ?? "",
                p.assistantMessageId,
                p.partId,
              );
            return;
          }
          case "tool.updated":
            if (session.status !== "waiting") updateSession("running");
            if (e.payload) updateTool(t, e.payload);
            return;
          case "permission.resolved":
          case "userInput.resolved": {
            const id = e.payload?.requestId;
            for (const p of t.pending.values())
              if (p.request.nativeRequestRef?.nativeId === id) settleRequest(t, p, "resolved");
            if (!t.pending.size) updateSession("running");
            return;
          }
          case "turn.completed": {
            const p = e.payload;
            if (!p) return yield* finish(t, "failed");
            return yield* finish(
              t,
              p.resultType === "success"
                ? "completed"
                : p.resultType === "cancelled"
                  ? "interrupted"
                  : "failed",
              p.resultType.startsWith("error_")
                ? makeProviderFailure({
                    class: "provider_error",
                    code: p.resultType,
                    message: "ZCode ended the turn: " + p.resultType.replaceAll("_", " "),
                  })
                : undefined,
              p,
            );
          }
          case "turn.failed": {
            if (!e.payload) return yield* finish(t, "failed");
            let { authFailure, failure } = classify(e.payload.error, hooks.getLimits?.());
            if (failure.class === "usage_limit" && !failure.resetAt && hooks.refreshLimits) {
              const refreshed = yield* hooks.refreshLimits;
              ({ authFailure, failure } = classify(e.payload.error, refreshed));
            }
            if (authFailure) yield* hooks.onAuthRequired;
            return yield* finish(t, "failed", failure);
          }
        }
      });
      yield* conn.notifications.pipe(
        Stream.runForEach((n) =>
          Effect.gen(function* () {
            if ("unrecognized" in n) return;
            if (n.method === "session/event") yield* onEvent(n.params);
            if (n.method === "process/exit") {
              exited = true;
              if (active)
                yield* finish(
                  active,
                  "failed",
                  makeProviderFailure({
                    class: "transport_error",
                    message: "The ZCode app-server exited during the turn.",
                    code: String(n.params.exitCode ?? "process_exit"),
                  }),
                  undefined,
                  true,
                );
              updateSession("error");
            }
          }),
        ),
        Effect.ensuring(Queue.end(events)),
        Effect.forkIn(scope),
      );
      const nativeOf = Effect.fn("GlmZcode.loadedThreadId")(function* (
        thread: OrchestrationV2ProviderThread,
      ) {
        if (
          exited ||
          !thread.nativeThreadRef?.nativeId ||
          loaded?.id !== thread.id ||
          loaded.nativeThreadRef?.nativeId !== thread.nativeThreadRef.nativeId
        )
          return yield* protocolError("The ZCode thread is not loaded in this session");
        return thread.nativeThreadRef.nativeId;
      });
      // ZCode tracks {mode, planEnabled} separately; sending the base mode first clears planEnabled.
      const syncMode = Effect.fn("GlmZcode.syncMode")(function* (
        sessionId: string,
        policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) {
        yield* conn.setMode({ sessionId, mode: permissionModeFor(policy) });
        if (policy.interactionMode === "plan") {
          yield* conn.setMode({ sessionId, mode: "plan" });
        }
      });
      const applySettings = Effect.fn("GlmZcode.applySettings")(
        function* (
          sessionId: string,
          selection: ModelSelection,
          policy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) {
          const model = selectModel(selection, models, providerId);
          const level = model.options.reasoningLevel;
          if (
            currentModel?.providerId !== model.providerId ||
            currentModel.modelId !== model.modelId
          ) {
            yield* conn.setModel({ sessionId, model, persistAsWorkspaceLastUsed: false });
            currentModel = model;
            currentLevel = undefined;
          }
          if (currentLevel !== level) {
            yield* conn.setThoughtLevel({
              sessionId,
              thoughtLevel: level,
              persistAsWorkspaceLastUsed: false,
            });
            currentLevel = level;
          }
          if (policy) yield* syncMode(sessionId, policy);
          if (session.model !== model.modelId) {
            session = { ...session, model: model.modelId, updatedAt: now() };
            emit({ type: "provider_session.updated", driver, providerSession: session });
          }
          return model;
        },
        Effect.mapError((c) => protocolError("Could not apply ZCode session settings", c)),
      );
      const threadRecord = (
        nativeId: string,
        appThreadId: TurnInput["threadId"],
        existing?: OrchestrationV2ProviderThread,
      ): OrchestrationV2ProviderThread => ({
        id: ids.providerThread({
          driver,
          providerInstanceId: instanceId,
          nativeThreadId: nativeId,
        }),
        driver,
        providerInstanceId: instanceId,
        ownerNodeId: null,
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        forkedFrom: null,
        handoffIds: [],
        pendingBackgroundTasks: [],
        nativeConversationHeadRef: null,
        createdAt: now(),
        ...existing,
        appThreadId,
        ...(existing?.nativeThreadRef?.nativeId && existing.nativeThreadRef.nativeId !== nativeId
          ? { nativeConversationHeadRef: null, contextUsage: null }
          : {}),
        providerSessionId,
        nativeThreadRef: ref(nativeId),
        status: "idle",
        updatedAt: now(),
      });
      const load = Effect.fn("GlmZcode.loadThread")(
        function* (
          appThreadId: TurnInput["threadId"],
          selection: ModelSelection,
          policy: TurnInput["runtimePolicy"],
          nativeId?: string,
          existing?: OrchestrationV2ProviderThread,
        ) {
          if (exited || active)
            return yield* protocolError(
              "Cannot load another ZCode thread while the worker is unavailable or busy",
            );
          if (loaded && nativeId && nativeId === loaded.nativeThreadRef?.nativeId) {
            yield* applySettings(nativeId, selection, policy);
            return loaded;
          }
          if (loaded?.nativeThreadRef?.nativeId) {
            yield* conn.closeSession({ sessionId: loaded.nativeThreadRef.nativeId });
            loaded = undefined;
            lastMessageId = undefined;
          }
          updateSession("starting", "connecting");
          const model = selectModel(selection, models, providerId);
          const mcp = Option.isSome(mcpSessions)
            ? yield* mcpSessions.value.read(appThreadId)
            : undefined;
          const common = {
            workspace,
            mcpServers: serversFor(mcp),
            thoughtLevel: model.options.reasoningLevel,
            ...(policy.workspace?.extraRoots.length
              ? { additionalDirectories: policy.workspace.extraRoots }
              : {}),
          };
          const source = nativeId ? "resume" : "create";
          const snapshot: ZCodeSessionSnapshot = nativeId
            ? yield* conn.resumeSession({ ...common, sessionId: nativeId })
            : yield* conn.createSession({
                ...common,
                model,
                mode: permissionModeFor(policy),
                titleGenerationEnabled: false,
              });
          const sid = snapshot.session.sessionId;
          if (nativeId && sid !== nativeId)
            return yield* protocolError("ZCode resumed a different session");
          if (isZCodeModelOptionListComplete(source)) {
            catalogRows = snapshot.settings.model.available.filter(
              (row) => row.ref.providerId === providerId && !row.disabledReason,
            );
            const available = availableModels(catalogRows);
            if (available.length) {
              models = available;
              yield* hooks.onCatalogUpdated(available);
            }
          }
          currentModel = snapshot.settings.model.current ?? snapshot.session.model;
          currentLevel =
            snapshot.settings.thoughtLevel.current ?? currentModel?.options?.reasoningLevel;
          lastMessageId = snapshot.messages.at(-1)?.info.messageId;
          return yield* Effect.gen(function* () {
            const subscription = yield* conn.subscribeSession({
              sessionId: sid,
              deliveryKind: "desktop-continuous",
              includeSnapshot: true,
            });
            if (subscription.sessionId !== sid)
              return yield* protocolError("ZCode subscribed to a different session");
            cursor = subscription.eventSeq;
            const record = threadRecord(sid, appThreadId, existing);
            loaded = record;
            if (nativeId) yield* applySettings(sid, selection, policy);
            else if (policy.interactionMode === "plan")
              yield* conn.setMode({ sessionId: sid, mode: "plan" });
            updateSession("ready");
            emit({ type: "provider_thread.updated", driver, providerThread: record });
            return record;
          }).pipe(
            Effect.onError(() => {
              loaded = undefined;
              return conn.closeSession({ sessionId: sid }).pipe(Effect.ignore);
            }),
          );
        },
        Effect.onError(() =>
          Effect.sync(() => {
            if (session.startupPhase) updateSession("error");
          }),
        ),
      );
      const start = Effect.fn("GlmZcode.startTurn")(function* (
        turnInput: TurnInput,
        compact: boolean,
      ) {
        const sessionId = yield* nativeOf(turnInput.providerThread);
        if (active)
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "ZCode already has an active turn",
            reason: "previous_turn_active",
          });
        if (turnInput.resume)
          return yield* new ProviderAdapter.ProviderResumeUnsupportedError({
            driver,
            providerThreadId: turnInput.providerThread.id,
          });
        const entity: OrchestrationV2ProviderTurn = {
          id: ids.providerTurn({
            driver,
            nativeTurnId: encodeId([turnInput.providerThread.id, turnInput.attemptId]),
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: null,
          nativeThreadRef: ref(sessionId),
          ordinal: turnInput.providerTurnOrdinal,
          status: "pending",
          startedAt: null,
          completedAt: null,
        };
        const t: Turn = {
          input: turnInput,
          entity,
          sending: false,
          dispatched: false,
          started: false,
          stopRequested: false,
          stopSent: false,
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          streams: new Map(),
          tools: new Map(),
          pending: new Map(),
          answered: new Map(),
          inputs: new Map(),
          previews: new Map(),
        };
        active = t;
        turnUpdated(t);
        const submission = Effect.gen(function* () {
          const model = yield* applySettings(
            sessionId,
            turnInput.modelSelection,
            turnInput.runtimePolicy,
          );
          const { message } = turnInput;
          const contextNotes = turnInput.appContext?.map((note) => {
            const updatedAt = note.updatedAt ? ` updated_at="${note.updatedAt}"` : "";
            return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
          });
          const content = yield* providerMessageTextWithAttachmentPaths({
            text: contextNotes?.length
              ? [...contextNotes, message.text].join("\n\n")
              : message.text,
            attachments: message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const format = catalogRows.find((row) => row.ref.modelId === model.modelId)?.properties
            .inputFormat;
          const attachments = message.attachments.flatMap((a) => {
            const localPath = host.resolveAttachmentPath(a);
            const kind =
              a.type === "image"
                ? "image"
                : a.mimeType === "application/pdf"
                  ? "pdf"
                  : a.mimeType.startsWith("video/")
                    ? "video"
                    : a.type;
            const supported =
              kind === "image"
                ? format?.supportsImage !== false
                : kind === "pdf"
                  ? format?.supportsPdf === true
                  : kind === "video"
                    ? format?.supportsVideo === true
                    : kind === "file" &&
                      !(
                        "source" in a &&
                        a.source &&
                        "_tag" in a.source &&
                        a.source._tag === "pasted-text"
                      );
            return localPath && supported
              ? [
                  {
                    kind,
                    localPath,
                    filename: a.name,
                    sizeBytes: a.sizeBytes,
                    mimeType: a.mimeType,
                  },
                ]
              : [];
          });
          if (active !== t) return;
          t.sending = true;
          yield* Effect.ensuring(
            Effect.gen(function* () {
              if (compact) {
                const instructions = message.text.replace(/^\s*\/compact\b/i, "").trim();
                const result = yield* conn.compactSession({
                  sessionId,
                  inputId: message.messageId,
                  ...(instructions ? { instructions } : {}),
                });
                if (result.compact?.state === "already_running")
                  return yield* protocolError("ZCode already has a compaction in progress");
              } else {
                yield* conn.sendMessage({
                  sessionId,
                  inputId: message.messageId,
                  content,
                  modelSelection: model,
                  ...(attachments.length ? { attachments } : {}),
                });
              }
              t.dispatched = true;
            }),
            Effect.sync(() => {
              t.sending = false;
            }),
          );
        });
        yield* submission.pipe(
          Effect.catch((cause) => {
            if (active !== t) return Effect.void;
            // A transport exit and a rejected in-flight send can arrive in either order.
            const rpcError = isRpcError(cause) ? cause : cause.cause;
            const lost =
              isRpcError(rpcError) &&
              rpcError.code === undefined &&
              rpcError.reason !== "invalid_result";
            return finish(
              t,
              "failed",
              makeProviderFailure({
                cause,
                class: lost ? "transport_error" : "provider_error",
                message: lost
                  ? "The ZCode worker disconnected."
                  : "ZCode could not start the turn.",
              }),
              undefined,
              lost,
            );
          }),
        );
      }, lifecycleLock.withPermit);
      const result: Runtime = {
        instanceId,
        driver,
        providerSessionId,
        get providerSession() {
          return session;
        },
        getModelContextWindow: (selection) => {
          const model = selectModel(selection, models, providerId);
          return catalogRows.find((row) => row.ref.modelId === model.modelId)?.contextWindow;
        },
        canResumeAfterRestart: true,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(events),
        ensureThread: (args) => {
          const existing = args.existingProviderThread;
          const nativeId = args.forceNewNativeThread
            ? undefined
            : (existing?.nativeThreadRef?.nativeId ??
              (loaded?.appThreadId === args.threadId
                ? loaded.nativeThreadRef?.nativeId
                : input.initialNativeThreadId));
          return load(
            args.threadId,
            args.modelSelection,
            args.runtimePolicy,
            nativeId ?? undefined,
            existing,
          ).pipe(
            lifecycleLock.withPermit,
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          );
        },
        resumeThread: (args) => {
          const thread = args.providerThread;
          const nativeId = thread.nativeThreadRef?.nativeId;
          const failed = (cause: unknown) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerSessionId,
              providerThreadId: thread.id,
              cause,
            });
          return nativeId
            ? load(
                args.threadId ?? thread.appThreadId ?? input.threadId,
                args.modelSelection ?? input.modelSelection,
                args.runtimePolicy ?? input.runtimePolicy,
                nativeId,
                thread,
              ).pipe(lifecycleLock.withPermit, Effect.mapError(failed))
            : Effect.fail(failed("Missing native session ID"));
        },
        startTurn: (turn) => start(turn, false),
        compactThread: (turn) => start(turn, true),
        applyModelSelection: ({ providerThread, modelSelection }) =>
          nativeOf(providerThread).pipe(
            Effect.flatMap((id) => applySettings(id, modelSelection)),
            Effect.asVoid,
            lifecycleLock.withPermit,
          ),
        steerTurn: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        interruptTurn: Effect.fn("GlmZcode.interruptTurn")(function* ({
          providerThread,
          providerTurnId,
        }) {
          const t = active;
          if (
            !t ||
            t.entity.id !== providerTurnId ||
            t.entity.providerThreadId !== providerThread.id
          )
            return;
          t.stopRequested = true;
          if (!t.dispatched && !t.sending) return yield* finish(t, "interrupted");
          yield* stop(t);
        }),
        respondToRuntimeRequest: Effect.fn("GlmZcode.respondToRequest")(function* (answer) {
          const t = active;
          const p = t?.pending.get(answer.requestId);
          const fail = (cause?: unknown) =>
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver,
              requestId: answer.requestId,
              cause,
            });
          if (!p || !t) return yield* fail();
          const reply = p.reply(answer);
          yield* conn.replyReverseRequest(p.protocolId, reply).pipe(Effect.mapError(fail));
          const nativeId = p.request.nativeRequestRef?.nativeId;
          if (nativeId) t.answered.set(nativeId, reply);
          settleRequest(t, p, "resolved", answer);
          if (t === active && !t.pending.size) updateSession("running");
        }),
        rollbackThread: ({ providerThread, target }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver,
              providerThreadId: providerThread.id,
              checkpointId: target.checkpointId,
              cause: "ZCode cannot rewind a conversation in place.",
            }),
          ),
        readThreadSnapshot: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver,
              providerThreadId: providerThread.id,
            }),
          ),
        forkThread: Effect.fn("GlmZcode.forkThread")(function* (args) {
          const source = args.sourceProviderThread;
          const fail = (cause: unknown) =>
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver,
              providerThreadId: source.id,
              cause,
            });
          const sessionId = source.nativeThreadRef?.nativeId;
          if (!sessionId || exited || active || source.providerInstanceId !== instanceId)
            return yield* fail("An idle GLM ZCode source with a native session ID is required.");
          const target = args.providerTurnId
            ? args.sourceProviderTurns?.find(
                (t) => t.id === args.providerTurnId && t.providerThreadId === source.id,
              )
            : undefined;
          if (
            args.providerTurnId &&
            (!target?.nativeTurnRef?.nativeId ||
              !source.nativeConversationHeadRef?.nativeId ||
              target.nativeTurnRef.nativeId !== source.nativeConversationHeadRef.nativeId)
          )
            return yield* fail(
              "GLM ZCode only forks natively from the latest turn without modifying workspace files.",
            );
          // The orchestrator forks in the destination worker. ZCode needs a resident parent for session/fork.
          const resident = loaded?.nativeThreadRef?.nativeId === sessionId;
          let headMessageId = resident ? lastMessageId : undefined;
          let fallbackTurnCount = 0;
          if (!resident) {
            const resumed = yield* conn.resumeSession({ sessionId }).pipe(Effect.mapError(fail));
            headMessageId = resumed.messages.at(-1)?.info.messageId;
            fallbackTurnCount = resumed.projection.turnCount;
          }
          const forkTarget = headMessageId
            ? ({ kind: "message", messageId: headMessageId } as const)
            : fallbackTurnCount > 0
              ? ({ kind: "turn", turnIndex: fallbackTurnCount - 1 } as const)
              : undefined;
          const fork = yield* (
            !forkTarget
              ? Effect.fail(fail("The source has no turns to fork."))
              : conn.forkSession({ sessionId, target: forkTarget }).pipe(Effect.mapError(fail))
          ).pipe(
            Effect.ensuring(
              resident ? Effect.void : conn.closeSession({ sessionId }).pipe(Effect.ignore),
            ),
          );
          const child: OrchestrationV2ProviderThread = {
            ...threadRecord(fork.forkedSessionId, args.targetThreadId),
            ownerNodeId: args.ownerNodeId ?? null,
            forkedFrom: { providerThreadId: source.id, providerTurnId: args.providerTurnId },
          };
          // The fork inherits its parent's tools. Reopen it with the destination thread's scoped MCP credentials.
          yield* conn.closeSession({ sessionId: fork.forkedSessionId }).pipe(Effect.mapError(fail));
          return yield* load(
            args.targetThreadId,
            args.modelSelection ?? input.modelSelection,
            args.runtimePolicy ?? input.runtimePolicy,
            fork.forkedSessionId,
            child,
          ).pipe(Effect.mapError(fail));
        }, lifecycleLock.withPermit),
        unloadThread: Effect.fn("GlmZcode.unloadThread")(function* ({ providerThread }) {
          if (!loaded || loaded.id !== providerThread.id) return;
          if (active)
            return yield* protocolError("Cannot close a ZCode thread during an active turn");
          const id = yield* nativeOf(providerThread);
          yield* conn
            .closeSession({ sessionId: id })
            .pipe(Effect.mapError((c) => protocolError("Could not close ZCode session", c)));
          loaded = undefined;
          lastMessageId = undefined;
        }, lifecycleLock.withPermit),
      };
      return result;
    }),
  });
});
type ProviderApprovalKind = Extract<
  OrchestrationV2TurnItem,
  { type: "approval_request" }
>["requestKind"];
