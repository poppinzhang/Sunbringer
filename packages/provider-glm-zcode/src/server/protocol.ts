import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const Id = Schema.NonEmptyString.check(Schema.isTrimmed());
const Nat = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const ObjectFields = Schema.Record(Schema.String, Schema.Unknown);
const optional = Schema.optionalKey;
const RpcId = Schema.Union([Schema.Int, Schema.String]);
export type ZCodeProtocolId = typeof RpcId.Type;

const RpcErrorPayload = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: optional(Schema.Unknown),
});
export type ZCodeRpcErrorPayload = typeof RpcErrorPayload.Type;
export class ZCodeRpcError extends Schema.TaggedError<
  ZCodeRpcError,
  { readonly brand: unique symbol }
>()("ZCodeRpcError", {
  operation: Schema.String,
  code: optional(Schema.Int),
  exitCode: optional(Schema.Int),
  reason: optional(Schema.Literals(["invalid_result"])),
  cause: optional(Schema.Defect()),
}) {
  override get message() {
    return `ZCode ${this.operation} failed${this.code === undefined ? "" : ` (RPC ${this.code})`}${this.exitCode === undefined ? "" : ` (exit ${this.exitCode})`}.`;
  }
}

const Workspace = Schema.Struct({
  workspacePath: Id,
  workspaceKey: Id,
  workspaceIdentity: optional(Id),
  remoteSessionId: optional(Id),
});
export type ZCodeWorkspace = typeof Workspace.Type;
const Selection = Schema.Struct({
  providerId: Id,
  modelId: Id,
  options: optional(Schema.Struct({ reasoningLevel: optional(Id) })),
});
export type ZCodeModelSelection = typeof Selection.Type;
const Mode = Schema.Literals(["plan", "build", "edit", "yolo", "guarded", "auto"]);
export type ZCodeMode = typeof Mode.Type;
const Delivery = Schema.Literals(["desktop-continuous", "web-remote-replayable"]);
const Level = Schema.Struct({ value: Id, label: Id, description: optional(Schema.String) });
const ModelOption = Schema.Struct({
  ref: Selection,
  label: Id,
  providerLabel: optional(Id),
  description: optional(Schema.String),
  contextWindow: optional(Nat),
  maxOutputTokens: optional(Nat),
  reasoning: optional(Schema.Struct({ levels: Schema.Array(Level), defaultLevel: optional(Id) })),
  properties: Schema.Struct({
    inputFormat: Schema.Struct({
      supportsText: Schema.Boolean,
      supportsImage: Schema.Boolean,
      supportsVideo: Schema.Boolean,
      supportsAudio: Schema.Boolean,
      supportsPdf: Schema.Boolean,
    }),
    outputFormat: Schema.Struct({ supportsText: Schema.Boolean }),
  }),
  disabledReason: optional(Schema.String),
});
export type ZCodeModelOption = typeof ModelOption.Type;

const AccountState = Schema.Struct({
  availability: Schema.Literals(["available", "pending", "unavailable", "unknown"]),
  entitled: Schema.Boolean,
  unavailableReason: optional(
    Schema.Literals(["not-authenticated", "not-connected", "credential-failed", "not-entitled"]),
  ),
  current: optional(Schema.Boolean),
  connectionKey: optional(Schema.String),
  effectiveAt: optional(Schema.Finite),
});
export interface ZCodeAccountConfigParams {
  readonly revision: string;
  readonly basedOnZCodeBuiltinRevision: string;
  readonly providers: Readonly<Record<string, unknown>>;
  readonly states: Readonly<Record<string, typeof AccountState.Type>>;
}
const AccountConfigResult = Schema.Struct({
  receivedRevision: Id,
  providerCount: Nat,
  status: Schema.Literals(["received", "unchanged"]),
});
export type ZCodeAccountConfigResult = typeof AccountConfigResult.Type;
const RuntimeHeadersParams = Schema.Struct({
  requestId: Id,
  sessionId: Id,
  turnId: optional(Id),
  workspace: Workspace,
  modelSelection: Selection,
  providerId: Id,
  expectedAccountScope: optional(Hash),
  rejectedProjectTokenFingerprint: optional(Hash),
  reason: Schema.Literal("model-request"),
  accountAccess: optional(
    Schema.Struct({
      type: Schema.Literal("zhipu-account"),
      accountType: Schema.Literals(["zai", "bigmodel"]),
      entitled: Schema.Boolean,
      mode: Schema.Literals([
        "individual-coding-plan",
        "team-coding-plan",
        "start-plan",
        "off-peak",
        "highspeed",
      ]),
    }),
  ),
});
export type ZCodeRuntimeHeadersParams = typeof RuntimeHeadersParams.Type;
interface RequestAuth {
  readonly apiKey?: string;
  readonly apiKeyId?: string;
  readonly accountScope?: string;
  readonly headers?: Readonly<Record<string, string>>;
}
export type ZCodeRuntimeHeadersResult =
  | {
      readonly headersApplied: true;
      readonly requestAuth: RequestAuth;
      readonly errorMessage?: string;
    }
  | { readonly headersApplied: false; readonly errorMessage?: string };

const RuntimePreferencesParams = Schema.Struct({
  sessionId: Id,
  scope: Schema.Literals(["runtime-materialization", "user-execution"]),
  workspace: optional(Workspace),
  directorySessionId: optional(Id),
});
export type ZCodeRuntimePreferencesParams = typeof RuntimePreferencesParams.Type;
export interface ZCodeRuntimePreferencesResult {
  readonly nativeSearchEnhancementsEnabled: boolean;
  readonly askUserQuestionAutoResolutionEnabled?: boolean;
  readonly additionalDirectories?: readonly string[];
  readonly toolSearchMode?: "off" | "local" | "auto";
  readonly totalTokensReminderEnabled?: boolean;
  readonly agentAlwaysBackgroundEnabled?: boolean;
  readonly subagentRuntimeConfigEnabled?: boolean;
  readonly appControlEnabled?: boolean;
  readonly memoryEnabled?: boolean;
  readonly integratedTerminalShell?:
    | { mode: "auto" }
    | { mode: "shell"; dialect: "cmd" | "git-bash"; id: string; label: string; path: string };
  readonly modelContextBudgetStrategy?: "legacy" | "preflight-v1";
}

type Obj = Readonly<Record<string, unknown>>;
type NameValue = { readonly name: string; readonly value: string };
type McpAuth =
  | {
      readonly type: "client_credentials";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly clientName?: string;
      readonly scope?: string;
    }
  | {
      readonly type: "authorization_code";
      readonly clientId?: string;
      readonly clientSecret?: string;
      readonly clientName?: string;
      readonly redirectPath?: string;
      readonly scope?: string;
    };
export type ZCodeMcpServer = {
  readonly name: string;
  readonly scope?: "user" | "workspace";
  readonly isolation?: "session" | "workspace";
  readonly protocolVersion?: "legacy" | "auto" | "2026-07-28";
  readonly alwaysLoad?: boolean;
  readonly timeoutMs?: number;
} & (
  | {
      readonly command: string;
      readonly cwd?: string;
      readonly args: readonly string[];
      readonly env: readonly NameValue[];
    }
  | {
      readonly type: "http" | "sse";
      readonly url: string;
      readonly headers: readonly NameValue[];
      readonly oauth?: McpAuth;
    }
);

type ImportHistory =
  | {
      source: "claudeCode";
      title?: string;
      createdAt?: number;
      updatedAt?: number;
      messages: ReadonlyArray<{ role: "user" | "assistant"; content: string; timestamp?: number }>;
    }
  | {
      source: "sharedContext";
      title: string;
      createdAt?: number;
      markdown: string;
      provenance: {
        shareId: string;
        contextId?: string;
        shareUrl?: string;
        status?: "pending" | "reserved" | "attached" | "discarded";
        projectionSha256: string;
        artifactSetSha256: string;
        formatterVersion: 1;
        markdownSha256: string;
        installedArtifacts: ReadonlyArray<{ artifactId: string; workspaceRelativePath: string }>;
      };
    };
interface DirectoryAndTools {
  readonly additionalDirectories?: readonly string[];
  readonly mcpServers?: readonly ZCodeMcpServer[];
  readonly toolAllowlist?: readonly string[];
  readonly toolDenylist?: readonly string[];
  readonly offPeakToolEnabled?: boolean;
  readonly dynamicWorkflowEnabled?: boolean;
  readonly dynamicWorkflowMode?: "disabled" | "onDemand" | "alwaysOn";
}
type Persistence = "immediate" | "deferred";
export interface ZCodeCreateSessionParams extends DirectoryAndTools {
  readonly workspace: ZCodeWorkspace;
  readonly sessionId?: string;
  readonly parentSessionId?: string;
  readonly mode?: ZCodeMode;
  readonly model?: ZCodeModelSelection;
  readonly persistence?: Persistence;
  readonly thoughtLevel?: string;
  readonly titleGenerationEnabled?: boolean;
  readonly importedHistory?: ImportHistory;
}
export interface ZCodeResumeSessionParams extends DirectoryAndTools {
  readonly sessionId: string;
  readonly workspace?: ZCodeWorkspace;
  readonly thoughtLevel?: string;
}
export interface ZCodeSubscribeSessionParams {
  readonly sessionId: string;
  readonly deliveryKind: typeof Delivery.Type;
  readonly afterSeq?: number;
  readonly includeSnapshot?: boolean;
}
interface ModelExecution {
  readonly selectionScope: "execution";
  readonly memoryExtraction?: "skip";
  readonly requestAuth?: RequestAuth;
  readonly offPeak?: { executionId: string; ticketId: string; providerErrorCode: string };
  readonly subagents?: { foregroundModel: "submission"; background: "deny" | "allow" };
  readonly selectionFallback?: {
    providerId: string;
    rules: ReadonlyArray<{
      reason:
        | "highspeed_card_expired"
        | "highspeed_request_failed"
        | "highspeed_selection_unavailable";
      providerErrorCode?: string;
    }>;
    target?: ZCodeModelSelection;
  };
}
type SessionMutation = { readonly sessionId: string; readonly expectedRevision?: number };
export type ZCodeSendMessageParams = SessionMutation & {
  readonly content: string;
  readonly modelSelectionBasis?: ZCodeModelSelection;
  readonly inputId?: string;
  readonly queryId?: string;
  readonly attachments?: readonly Obj[];
  readonly browserAmbientContext?: { tabCount: number; currentUrl?: string };
  readonly expectedProviderRevision?: string;
  readonly botDeliveryTarget?: {
    provider: "feishu" | "lark" | "weixin";
    botId: string;
    providerUserId: string;
    chatType: "private" | "group";
    threadId?: string;
    rootMessageId?: string;
  };
  readonly toolDenylist?: readonly string[];
} & (
    | { readonly modelSelection: ZCodeModelSelection; readonly modelExecution?: ModelExecution }
    | { readonly modelSelection?: never; readonly modelExecution?: never }
  ) &
  (
    | {
        readonly automationId?: string;
        readonly offPeakTaskId?: never;
        readonly offPeakRunType?: never;
      }
    | {
        readonly automationId?: never;
        readonly offPeakTaskId: string;
        readonly offPeakRunType?: "init" | "resume";
      }
  );
type HistoryTarget =
  | { kind: "turn"; turnIndex: number }
  | { kind: "message"; messageId: string }
  | { kind: "checkpoint"; checkpointId: string }
  | { kind: "latestCheckpoint" };

const Decision = Schema.Literals(["allow", "deny", "escalate", "modify"]);
const PermissionUpdate = Schema.Struct({
  type: Schema.Literal("addRules"),
  behavior: Schema.Literals(["allow", "deny", "ask"]),
  rules: Schema.NonEmptyArray(
    Schema.Struct({ toolName: Id, ruleContent: optional(Schema.String) }),
  ),
});
const PermissionReply = Schema.Struct({
  decision: Decision,
  reason: optional(Schema.String),
  modifiedInput: optional(Schema.Unknown),
  permissionUpdates: optional(Schema.Array(PermissionUpdate)),
});
export type ZCodePermissionReply = typeof PermissionReply.Type;
const Origin = Schema.Struct({
  kind: Schema.Literal("subagent"),
  agentId: Id,
  agentType: Id,
  childSessionId: Id,
  childTurnId: optional(Id),
  description: optional(Schema.String),
  parentSessionId: Id,
  parentToolCallId: optional(Id),
  parentTurnId: optional(Id),
});
const permissionFields = {
  toolCallId: Id,
  toolName: Id,
  riskLevel: Schema.Literals(["low", "medium", "high", "critical"]),
  reason: Schema.String,
  input: Schema.Unknown,
  origin: optional(Origin),
  options: Schema.NonEmptyArray(
    Schema.Struct({
      optionId: Id,
      kind: Id,
      name: Id,
      description: optional(Schema.String),
      response: PermissionReply,
    }),
  ),
};
const PermissionRequestParams = Schema.Struct({
  ...permissionFields,
  requestId: Id,
  sessionId: Id,
  turnId: optional(Id),
});
export type ZCodePermissionRequestParams = typeof PermissionRequestParams.Type;
const PermissionRequested = Schema.Struct({
  ...permissionFields,
  requestId: optional(Id),
  suggestedPermissionUpdates: optional(Schema.Array(PermissionUpdate)),
  approvalMode: optional(Schema.Literal("user-once")),
  childSessionId: optional(Id),
  background: optional(Schema.Boolean),
});
export type ZCodePermissionRequestedPayload = typeof PermissionRequested.Type;
const PermissionResolved = Schema.Struct({
  requestId: optional(Id),
  toolCallId: Id,
  toolName: optional(Id),
  decision: optional(Decision),
  reason: optional(Schema.String),
  modifiedInput: optional(Schema.Unknown),
  inputSummary: optional(Schema.Unknown),
  childSessionId: optional(Id),
  background: optional(Schema.Boolean),
});
export type ZCodePermissionResolvedPayload = typeof PermissionResolved.Type;
const UserInputParams = Schema.Struct({
  requestId: Id,
  sessionId: Id,
  turnId: optional(Id),
  toolCallId: optional(Id),
  toolName: optional(Id),
  prompt: optional(Schema.String),
  questions: optional(
    Schema.NonEmptyArray(
      Schema.Struct({
        question: Id,
        header: Id,
        multiSelect: optional(Schema.Boolean),
        options: Schema.NonEmptyArray(
          Schema.Struct({
            value: Id,
            label: Id,
            description: optional(Schema.String),
            preview: optional(Schema.String),
          }),
        ),
      }),
    ),
  ),
  input: optional(Schema.Unknown),
  origin: optional(Origin),
  schema: optional(Schema.Unknown),
});
export type ZCodeUserInputRequestParams = typeof UserInputParams.Type;
export interface ZCodeUserInputReply {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Obj;
  readonly reason?: string;
}

export function buildUserInputAcceptReply(
  params: ZCodeUserInputRequestParams,
  answers: Readonly<Record<string, string | readonly string[]>>,
): ZCodeUserInputReply {
  const keys = new Set(params.questions?.map(({ question }) => question));
  return {
    action: "accept",
    content: {
      answers: Object.fromEntries(Object.entries(answers).filter(([text]) => keys.has(text))),
    },
  };
}
export function buildPlanApprovalReply(
  decision: "approve" | "feedback" | "decline",
  feedback = "",
): ZCodeUserInputReply {
  if (decision === "decline") return { action: "decline" };
  return { action: "accept", content: { answer: decision === "approve" ? "approve" : feedback } };
}
const planApproval = Schema.is(Schema.Struct({ interaction: Schema.Literal("plan_approval") }));
export function isPlanApprovalRequest(params: ZCodeUserInputRequestParams) {
  return planApproval(params.schema);
}
export function isZCodeModelOptionListComplete(
  source: "create" | "resume" | "subscribe" | "setter",
) {
  return source === "create" || source === "resume";
}

const Attribution = Schema.Struct({
  source: optional(Schema.Literals(["provider", "runtime", "tool", "network"])),
  reason: optional(Schema.String),
  errorPhase: optional(
    Schema.Literals([
      "prepare",
      "configuration",
      "connect",
      "response",
      "stream",
      "parse",
      "validation",
      "unhandled",
    ]),
  ),
  exceptionKind: optional(
    Schema.Literals([
      "api_call",
      "generic",
      "protocol",
      "provider_business",
      "transport",
      "type_error",
      "validation",
    ]),
  ),
  providerId: optional(Schema.String),
  modelId: optional(Schema.String),
  providerKind: optional(Schema.String),
  transport: optional(Schema.Literals(["http", "sse", "websocket"])),
  statusCode: optional(Schema.Finite),
  providerErrorCode: optional(Schema.String),
  retryable: optional(Schema.Boolean),
  highspeedCardId: optional(Schema.NullOr(Schema.String)),
  highspeedFallbackUnavailable: optional(Schema.Boolean),
});
const ErrorDetail = Schema.Struct({
  type: Id,
  message: Id,
  stack: optional(Schema.String),
  code: optional(Schema.String),
  detail: optional(Schema.String),
  underlyingErrorMessage: optional(Schema.String),
  underlyingErrorDetail: optional(Schema.String),
  attribution: optional(Attribution),
  retryable: optional(Schema.Boolean),
  data: optional(Schema.Unknown),
});
export type ZCodeErrorDetail = typeof ErrorDetail.Type;
const TurnStarted = Schema.Struct({
  turnNumber: Nat,
  input: Schema.String,
  inputId: optional(Id),
  queryId: optional(Id),
  isFirstMessage: optional(Schema.Boolean),
  executionStartedAt: optional(Schema.Finite),
  workflowLaunch: optional(
    Schema.Struct({
      runId: Id,
      toolCallId: Id,
      name: optional(Id),
      scope: optional(Schema.Literals(["global", "project"])),
      path: optional(Id),
      args: optional(ObjectFields),
      description: optional(Schema.String),
      display: optional(ObjectFields),
      script: optional(Schema.String),
      amend: optional(ObjectFields),
    }),
  ),
  epilogueStart: optional(Nat),
  automationId: optional(Id),
  offPeakTaskId: optional(Id),
  offPeakRunType: optional(Schema.Literals(["init", "resume"])),
  inputSource: optional(
    Schema.Literals([
      "agent_listing_delta",
      "background_task",
      "fork",
      "goal_state_change",
      "goal-continuation",
      "plugin_reference",
      "bot_topic_context",
      "rewind",
      "selection_side_chat",
      "subagent",
      "subagent_message",
      "todo_reminder",
      "workflow_launch",
      "shared_context",
    ]),
  ),
  inputOrigin: optional(Schema.Literals(["desktop", "mobile"])),
  inputVisibility: optional(Schema.Literals(["user-visible", "model-only"])),
  executionKind: optional(Schema.Literals(["agent", "controlOnly"])),
  targetId: optional(Id),
  messageId: optional(Id),
  foregroundExecutionId: optional(Id),
  intent: optional(ObjectFields),
  originMeta: optional(ObjectFields),
  backgroundSource: optional(Schema.Literals(["bash", "subagent"])),
  attachments: optional(Schema.Array(ObjectFields)),
});
export type ZCodeTurnStartedPayload = typeof TurnStarted.Type;
const TurnCompleted = Schema.Struct({
  response: Schema.String,
  tokenCount: Nat,
  usage: optional(Schema.Unknown),
  toolCallCount: Nat,
  historyRoundCount: optional(Nat),
  duration: Schema.Finite,
  cacheStats: optional(
    Schema.Struct({
      totalMessages: Nat,
      cachedMessages: Nat,
      lastCacheHit: Schema.Boolean,
      cacheReadTokens: optional(Nat),
    }),
  ),
  inputId: optional(Id),
  resultType: Schema.Literals([
    "success",
    "cancelled",
    "error_max_turns",
    "error_max_budget",
    "error_during_execution",
    "error_max_tool_calls",
  ]),
  backgroundSubagentResultConsumed: optional(Schema.Boolean),
});
export type ZCodeTurnCompletedPayload = typeof TurnCompleted.Type;
const TurnFailed = Schema.Struct({
  error: ErrorDetail,
  turnPhase: Schema.String,
  inputId: optional(Id),
  backgroundSubagentResultConsumed: optional(Schema.Boolean),
});
export type ZCodeTurnFailedPayload = typeof TurnFailed.Type;
const Streaming = Schema.Struct({
  kind: Schema.Literals([
    "start",
    "finish",
    "error",
    "text_start",
    "text_delta",
    "text_end",
    "reasoning_start",
    "reasoning_delta",
    "reasoning_end",
    "tool_input_start",
    "tool_input_delta",
    "tool_input_end",
    "tool_call",
  ]),
  assistantMessageId: optional(Schema.String),
  partId: optional(Schema.String),
  delta: optional(Schema.String),
  done: optional(Schema.Boolean),
  input: optional(Schema.Unknown),
  toolCallId: optional(Schema.String),
  toolName: optional(Schema.String),
  providerExecuted: optional(Schema.Boolean),
});
export type ZCodeStreamingPayload = typeof Streaming.Type;
export const ZCodeFileDiffDisplay = Schema.Struct({
  kind: Schema.Literal("file_diff"),
  filePath: Schema.String,
  additions: Nat,
  deletions: Nat,
  structuredPatch: Schema.Array(
    Schema.Struct({
      oldStart: Schema.Int,
      oldLines: Schema.Int,
      newStart: Schema.Int,
      newLines: Schema.Int,
      lines: Schema.Array(Schema.String),
    }),
  ),
  truncated: optional(Schema.Boolean),
});
export type ZCodeFileDiffDisplay = typeof ZCodeFileDiffDisplay.Type;

const toolFields = {
  toolCallId: Id,
  toolName: optional(Schema.String),
  parentToolCallId: optional(Id),
  source: optional(Schema.Literal("subagent")),
  agentId: optional(Id),
  agentType: optional(Id),
  background: optional(Schema.Boolean),
  childSessionId: optional(Id),
  childToolCallId: optional(Id),
  description: optional(Schema.String),
};
const ToolUpdated = Schema.Union([
  Schema.Struct({
    ...toolFields,
    kind: Schema.Literal("scheduled"),
    toolName: Id,
    assistantMessageId: optional(Id),
    input: optional(Schema.Unknown),
    inputByteLength: optional(Nat),
    inputOmitted: optional(Schema.Boolean),
    inputRef: optional(Schema.Literal("model_stream")),
    dependencies: optional(Schema.Array(Id)),
    parallelGroupIndex: optional(Nat),
    canRunParallel: optional(Schema.Boolean),
    schedule: optional(ObjectFields),
  }),
  Schema.Struct({
    ...toolFields,
    kind: Schema.Literal("started"),
    startedAt: Schema.Union([Nat, Id]),
  }),
  Schema.Struct({
    ...toolFields,
    kind: Schema.Literal("progress"),
    elapsedMs: optional(Schema.Finite),
    pid: optional(Schema.Int),
    stdoutBytes: optional(Nat),
    stderrBytes: optional(Nat),
    outputBytes: optional(Nat),
    outputPreview: optional(
      Schema.Struct({
        text: Schema.String,
        fullText: Schema.String,
        totalLines: Nat,
        totalBytes: Nat,
        linesEstimated: Schema.Boolean,
      }),
    ),
    stdoutTail: optional(Schema.String),
    stderrTail: optional(Schema.String),
  }),
  Schema.Struct({
    ...toolFields,
    kind: Schema.Literal("result"),
    result: ObjectFields,
    duration: Schema.Finite,
  }),
  Schema.Struct({ ...toolFields, kind: Schema.Literal("error"), error: ErrorDetail }),
  Schema.Struct({
    kind: Schema.Literal("batch"),
    toolCallIds: Schema.Array(Id),
    successCount: Nat,
    errorCount: Nat,
  }),
  Schema.Struct({ ...toolFields, kind: Schema.Literal("raw"), payload: ObjectFields }),
]);
export type ZCodeToolUpdatedPayload = typeof ToolUpdated.Type;

const eventFields = {
  eventId: Id,
  sessionId: Id,
  turnId: optional(Id),
  seq: Nat,
  traceId: optional(Id),
  timestamp: Nat,
  deliveryKind: optional(Delivery),
};
function sessionEvent<const T extends string, S extends Schema.Constraint>(type: T, payload: S) {
  return Schema.Struct({ ...eventFields, type: Schema.Literal(type), payload: optional(payload) });
}
export const ZCodeSessionEvent = Schema.Union([
  sessionEvent("turn.started", TurnStarted),
  sessionEvent("turn.completed", TurnCompleted),
  sessionEvent("turn.failed", TurnFailed),
  sessionEvent("tool.updated", ToolUpdated),
  sessionEvent("model.streaming", Streaming),
  sessionEvent("permission.requested", PermissionRequested),
  sessionEvent("permission.resolved", PermissionResolved),
  Schema.Struct({
    ...eventFields,
    type: Schema.Literals([
      "session.created",
      "session.resumed",
      "session.updated",
      "session.titleUpdated",
      "session.closed",
      "turn.steerQueued",
      "turn.steerDrained",
      "message.upserted",
      "message.removed",
      "part.started",
      "part.delta",
      "part.upserted",
      "part.removed",
      "userInput.requested",
      "userInput.resolved",
      "checkpoint.created",
      "rewind.triggered",
      "streamRecovery.updated",
    ]),
    payload: optional(ObjectFields),
  }),
]);
export type ZCodeSessionEvent = typeof ZCodeSessionEvent.Type;
const StateUpdated = Schema.Struct({
  type: Schema.Literal("state.updated"),
  scope: Schema.Literals(["server", "workspace", "session"]),
  workspace: optional(Workspace),
  sessionId: optional(Id),
  revision: Nat,
  reason: optional(Schema.String),
  patch: Schema.Unknown,
});
export type ZCodeStateUpdatedParams = typeof StateUpdated.Type;
const Status = Schema.Literals(["idle", "running", "waiting", "paused", "completed", "error"]);
const Goal = Schema.Struct({
  sessionId: Id,
  targetId: Id,
  objective: Id,
  summaryTitle: optional(Schema.NullOr(Id)),
  status: Schema.Literals(["active", "paused", "budget_limited", "complete"]),
  tokenBudget: Schema.NullOr(Nat),
  tokensUsed: Nat,
  timeUsedSeconds: Nat,
  activeInputId: optional(Schema.NullOr(Id)),
  activeRunStartedAtMs: optional(Schema.NullOr(Nat)),
  activeRunLastSeenAtMs: optional(Schema.NullOr(Nat)),
  createdAt: Nat,
  updatedAt: Nat,
});
const Todo = Schema.Struct({
  content: Id,
  status: Schema.Literals(["pending", "in_progress", "completed"]),
  priority: Schema.Literals(["high", "medium", "low"]),
});
const partFields = { partId: Id, sessionId: Id, messageId: Id };
const ToolState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), input: ObjectFields, raw: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("running"),
    input: ObjectFields,
    title: optional(Schema.String),
    metadata: optional(ObjectFields),
    startedAt: Nat,
  }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    input: ObjectFields,
    output: Schema.String,
    title: Schema.String,
    metadata: ObjectFields,
    startedAt: Nat,
    completedAt: Nat,
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    input: ObjectFields,
    error: Schema.String,
    metadata: optional(ObjectFields),
    startedAt: Nat,
    completedAt: Nat,
  }),
]);
const MessagePart = Schema.Union([
  Schema.Struct({
    ...partFields,
    type: Schema.Literals(["text", "reasoning"]),
    text: Schema.String,
    metadata: optional(ObjectFields),
  }),
  Schema.Struct({
    ...partFields,
    type: Schema.Literal("tool"),
    callId: Id,
    tool: Id,
    state: ToolState,
    metadata: optional(ObjectFields),
  }),
  Schema.StructWithRest(
    Schema.Struct({
      ...partFields,
      type: Schema.Literals([
        "file",
        "step-start",
        "step-finish",
        "snapshot",
        "patch",
        "compaction",
        "timeline",
        "subagent",
        "agent",
        "retry",
      ]),
    }),
    [ObjectFields],
  ),
]);
export const ZCodeSessionSnapshot = Schema.Struct({
  protocol: Schema.Struct({ name: Schema.Literal("ZCode Protocol"), version: Schema.Literal(1) }),
  session: Schema.Struct({
    sessionId: Id,
    directorySessionId: optional(Id),
    workspace: Workspace,
    parentSessionId: optional(Id),
    traceId: optional(Id),
    sessionKind: Schema.Literals([
      "interactive",
      "fork",
      "selection_side_chat",
      "workflow_parent",
      "workflow_child",
      "subagent_child",
      "nested_workflow_child",
    ]),
    title: Schema.String,
    titleSource: optional(Schema.Literals(["default", "first_input", "generated", "custom"])),
    mode: Mode,
    status: Status,
    model: optional(Selection),
    target: optional(Schema.NullOr(Goal)),
    createdAt: Nat,
    updatedAt: Nat,
  }),
  settings: Schema.Struct({
    model: Schema.Struct({
      current: optional(Selection),
      available: Schema.Array(ModelOption),
      lastUsed: optional(Selection),
    }),
    thoughtLevel: Schema.Struct({
      enabled: Schema.Boolean,
      current: optional(Id),
      defaultLevel: optional(Id),
      available: Schema.Array(Level),
    }),
    mode: Schema.Struct({ current: Mode }),
    permission: optional(Schema.Struct({ mode: optional(Mode), rulesRevision: optional(Nat) })),
  }),
  projection: Schema.Struct({
    sessionId: Id,
    status: Status,
    mode: Mode,
    turnCount: Nat,
    totalTokenCount: Nat,
    contextUsed: Nat,
    contextWindow: Nat,
    currentTurnId: optional(Id),
    pendingPermissions: Schema.Array(
      Schema.Struct({
        ...permissionFields,
        input: optional(Schema.Unknown),
        requestId: Id,
        requestedAt: Nat,
      }),
    ),
    activeToolCalls: Schema.Array(
      Schema.Struct({
        toolCallId: Id,
        toolName: Id,
        status: Schema.Literals(["pending", "running", "completed", "failed", "denied"]),
        startedAt: optional(Nat),
      }),
    ),
    backgroundJobs: Schema.Array(ObjectFields),
    target: optional(Schema.NullOr(Goal)),
    lastError: optional(ErrorDetail),
  }),
  runtime: Schema.Struct({
    eventSeq: Nat,
    stateRevision: Nat,
    deliveryKind: optional(Delivery),
    activeTurnId: optional(Id),
    activeTurnKind: optional(Schema.Literals(["regular", "compact", "rewind"])),
    pendingRequestIds: Schema.Array(Id),
    apiRetry: optional(Schema.NullOr(ObjectFields)),
    contextUsage: optional(
      Schema.Struct({
        used: Nat,
        size: Nat,
        cost: Schema.NullOr(Schema.Struct({ amount: Schema.Finite, currency: Id })),
        cache: optional(ObjectFields),
        breakdown: optional(Schema.Array(ObjectFields)),
      }),
    ),
    goalVerifications: optional(Schema.Array(ObjectFields)),
    goalVerificationTimeline: optional(Schema.Array(ObjectFields)),
  }),
  messages: Schema.Array(
    Schema.Struct({
      info: Schema.StructWithRest(
        Schema.Struct({
          messageId: Id,
          sessionId: Id,
          role: Schema.Literals(["user", "assistant"]),
          agent: Id,
          time: Schema.Struct({ created: Nat, completed: optional(Nat) }),
          model: optional(Selection),
        }),
        [ObjectFields],
      ),
      parts: Schema.Array(MessagePart),
    }),
  ),
  goalStats: optional(
    Schema.Struct({
      timeUsedSeconds: Nat,
      tokensUsed: Nat,
      tokenBudget: Schema.NullOr(Nat),
      contextUsed: Nat,
      contextWindow: Nat,
      toolCallCount: Nat,
      iterationCount: Nat,
    }),
  ),
  todos: optional(Schema.Array(Todo)),
  todoGroups: optional(
    Schema.Array(
      Schema.Struct({
        id: Id,
        source: Schema.Literals(["goal_iteration", "session"]),
        goalIteration: optional(Nat),
        targetId: optional(Id),
        startedAt: optional(Nat),
        updatedAt: optional(Nat),
        todos: Schema.Array(Todo),
      }),
    ),
  ),
  slashCommands: optional(
    Schema.Array(
      Schema.Struct({
        name: Id,
        description: Schema.String,
        inputHint: optional(Schema.String),
        source: optional(Schema.Literals(["builtin", "custom"])),
      }),
    ),
  ),
});
export type ZCodeSessionSnapshot = typeof ZCodeSessionSnapshot.Type;

const Trace = Schema.Struct({
  traceId: optional(Id),
  spanId: optional(Id),
  parentId: optional(Id),
  traceparent: optional(Id),
});
const callFields = { method: Id, params: optional(Schema.Unknown), trace: optional(Trace) };
const Frame = Schema.Union([
  Schema.Struct({ id: RpcId, ...callFields }),
  Schema.Struct(callFields),
  Schema.Struct({ id: RpcId, result: Schema.Unknown }),
  Schema.Struct({ id: RpcId, error: RpcErrorPayload }),
]);
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Frame), {
  onExcessProperty: "error",
});
const encodeLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const CancelHeaders = Schema.Struct({ requestId: Id, sessionId: Id, workspace: Workspace });
const ProcessExit = Schema.Struct({ exitCode: Schema.NullOr(Schema.Int) });
type Notification<M extends string, P> = {
  readonly method: M;
  readonly params: P;
  readonly trace?: typeof Trace.Type;
};
export type ZCodeInboundNotification =
  | Notification<"session/event", ZCodeSessionEvent>
  | Notification<"state.updated", ZCodeStateUpdatedParams>
  | Notification<"interaction/providerRuntimeHeadersCancelled", typeof CancelHeaders.Type>
  | Notification<"process/exit", typeof ProcessExit.Type>
  | {
      readonly unrecognized: true;
      readonly method: string;
      readonly params?: unknown;
      readonly trace?: typeof Trace.Type;
    };

export interface ZCodeReverseRequestHandlers {
  readonly onRequestProviderRuntimeHeaders: (
    params: ZCodeRuntimeHeadersParams,
  ) => Effect.Effect<ZCodeRuntimeHeadersResult, ZCodeRpcErrorPayload>;
  readonly onRequestPermission: (
    params: ZCodePermissionRequestParams,
    protocolId: ZCodeProtocolId,
  ) => Effect.Effect<ZCodePermissionReply | null>;
  readonly onRequestUserInput: (
    params: ZCodeUserInputRequestParams,
    protocolId: ZCodeProtocolId,
  ) => Effect.Effect<ZCodeUserInputReply | null>;
  readonly onRequestRuntimePreferences?: (
    params: ZCodeRuntimePreferencesParams,
  ) => Effect.Effect<ZCodeRuntimePreferencesResult>;
  readonly onReadReplyLanguage?: () => Effect.Effect<{ readonly language: null }>;
}
type StdioError = PlatformError.PlatformError | ZCodeRpcError;
export interface ZCodeStdioTransport {
  readonly stdin: Sink.Sink<void, Uint8Array, never, StdioError>;
  readonly stdout: Stream.Stream<Uint8Array, StdioError>;
  readonly stderr: Stream.Stream<Uint8Array, StdioError>;
  readonly exitCode: Effect.Effect<number, StdioError>;
  readonly terminate: Effect.Effect<void, StdioError>;
}
const SubscribeResult = Schema.Struct({
  sessionId: Id,
  eventSeq: Nat,
  events: Schema.Array(ZCodeSessionEvent),
  snapshot: optional(ZCodeSessionSnapshot),
});
const SendAck = Schema.Struct({
  sessionId: Id,
  accepted: Schema.Literal(true),
  stateRevision: Nat,
});
const ForkResult = Schema.Struct({
  forkedSessionId: Id,
  parentSessionId: optional(Id),
  targetMessageId: optional(Id),
  targetCheckpointId: optional(Id),
  response: Schema.String,
  snapshot: ZCodeSessionSnapshot,
});
const CompactResult = Schema.Struct({
  response: Schema.String,
  snapshot: ZCodeSessionSnapshot,
  compact: optional(
    Schema.Struct({
      state: Schema.Literals(["accepted", "already_running"]),
      inputId: optional(Id),
      operationId: optional(Id),
    }),
  ),
});
const Capabilities = Schema.Record(Schema.String, Schema.Boolean);
const Refreshed = Schema.Struct({ refreshed: Schema.Literal(true) });
const Stopped = Schema.Struct({});
const Closed = Schema.Struct({ closed: optional(Schema.Boolean) });
const SessionId = Schema.Struct({ sessionId: Id });

const isJson = Schema.is(Schema.Json);
const isRpcErrorPayload = Schema.is(RpcErrorPayload);
const isPermissionRequestParams = Schema.is(PermissionRequestParams);
const isUserInputParams = Schema.is(UserInputParams);
const isRuntimeHeadersParams = Schema.is(RuntimeHeadersParams);
const isRuntimePreferencesParams = Schema.is(RuntimePreferencesParams);
const isSessionId = Schema.is(SessionId);
const isCancelHeaders = Schema.is(CancelHeaders);
const isZCodeSessionEvent = Schema.is(ZCodeSessionEvent);
const isStateUpdated = Schema.is(StateUpdated);
const isProcessExit = Schema.is(ProcessExit);

interface ReverseCall {
  readonly sessionId: string;
  readonly firstId: ZCodeProtocolId;
  latestId: ZCodeProtocolId;
  readonly key?: string;
  readonly cancelled: Deferred.Deferred<void>;
}
type WorkerCall = Extract<typeof Frame.Type, { id: ZCodeProtocolId; method: string }>;
const keyFor = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);
const gracePeriod = "500 millis";

export const makeZCodeAppServerConnection = Effect.fn("ZCodeAppServer.connect")(function* (
  transport: ZCodeStdioTransport,
  handlers: ZCodeReverseRequestHandlers,
) {
  const scope = yield* Effect.scope;
  const io = yield* Scope.fork(scope, "parallel");
  const callbacks = yield* Scope.fork(scope, "parallel");
  const notifications = yield* Queue.unbounded<ZCodeInboundNotification, Cause.Done>();
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();
  const pending = new Map<
    ZCodeProtocolId,
    { method: string; waiter: Deferred.Deferred<unknown, ZCodeRpcError> }
  >();
  const reverseById = new Map<ZCodeProtocolId, ReverseCall>();
  const reverseByKey = new Map<string, ReverseCall>();
  let nextId = 1;
  let terminal: ZCodeRpcError | undefined;
  let stderrTail = "";

  // A reannouncement replaces the wire ID. The callback keeps the first ID as a stable reply handle.
  const forget = (call: ReverseCall) => {
    reverseById.delete(call.firstId);
    reverseById.delete(call.latestId);
    if (call.key !== undefined) reverseByKey.delete(call.key);
  };
  const settle = Effect.fn("ZCodeAppServer.settle")(function* (error: ZCodeRpcError) {
    if (terminal) return;
    terminal = error;
    for (const { waiter } of pending.values()) yield* Deferred.fail(waiter, error);
    pending.clear();
    reverseById.clear();
    reverseByKey.clear();
    yield* Queue.end(outgoing);
    if (error.operation !== "close") {
      yield* Queue.offer(notifications, {
        method: "process/exit",
        params: { exitCode: error.exitCode ?? null },
      });
    }
    yield* Queue.end(notifications);
    yield* Scope.close(callbacks, Exit.void);
  }, Effect.uninterruptible);

  // These helpers share the caller's span, including for each incoming streaming delta.
  const send = Effect.fnUntraced(function* (frame: typeof Frame.Type) {
    if (terminal) return yield* terminal;
    const line = yield* encodeLine(frame).pipe(
      Effect.mapError((cause) => new ZCodeRpcError({ operation: "encode", cause })),
    );
    if (!(yield* Queue.offer(outgoing, line + "\n")))
      return yield* terminal ?? new ZCodeRpcError({ operation: "write" });
  });
  const answer = Effect.fnUntraced(function* (
    id: ZCodeProtocolId,
    response: { result: unknown } | { error: ZCodeRpcErrorPayload },
  ) {
    const call = reverseById.get(id);
    if (!call) return yield* terminal ?? new ZCodeRpcError({ operation: "reply", code: -32600 });
    const valid =
      "result" in response
        ? isJson(response.result)
        : isRpcErrorPayload(response.error) && isJson(response.error);
    if (!valid) {
      return yield* new ZCodeRpcError({ operation: "reply", code: -32602 });
    }
    forget(call);
    yield* send({ id: call.latestId, ...response });
    yield* Deferred.succeed(call.cancelled, undefined);
  });
  const replyReverseRequest = (id: ZCodeProtocolId, result: unknown) => answer(id, { result });
  const failReverseRequest = (id: ZCodeProtocolId, error: ZCodeRpcErrorPayload) =>
    answer(id, { error });
  const errorReverseRequest = (
    id: ZCodeProtocolId,
    code: number,
    message: string,
    data?: unknown,
  ) => failReverseRequest(id, { code, message, ...(data === undefined ? {} : { data }) });

  const cancel = Effect.fnUntraced(function* (call: ReverseCall | undefined) {
    if (call) {
      forget(call);
      yield* Deferred.succeed(call.cancelled, undefined);
    }
  });
  const handle = Effect.fnUntraced(function* (
    id: ZCodeProtocolId,
    method: string,
    params: { readonly sessionId: string; readonly requestId?: string },
    action: Effect.Effect<unknown, ZCodeRpcErrorPayload>,
  ) {
    const key =
      params.requestId === undefined
        ? undefined
        : keyFor([method, params.sessionId, params.requestId]);
    const previous = key === undefined ? undefined : reverseByKey.get(key);
    if (previous) {
      if (previous.latestId !== previous.firstId) reverseById.delete(previous.latestId);
      previous.latestId = id;
      reverseById.set(id, previous);
      return;
    }
    const call: ReverseCall = {
      sessionId: params.sessionId,
      firstId: id,
      latestId: id,
      cancelled: yield* Deferred.make<void>(),
      ...(key === undefined ? {} : { key }),
    };
    reverseById.set(id, call);
    if (key !== undefined) reverseByKey.set(key, call);
    const work = action.pipe(
      Effect.matchCauseEffect({
        onSuccess: (result) => (result === null ? Effect.void : replyReverseRequest(id, result)),
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void;
          const failure = Cause.findErrorOption(cause);
          return failReverseRequest(
            id,
            Option.isSome(failure)
              ? failure.value
              : { code: -32603, message: "Host request failed" },
          );
        },
      }),
    );
    const respond = work.pipe(
      Effect.catch(() =>
        reverseById.get(id) === call
          ? failReverseRequest(id, { code: -32603, message: "Invalid host response" })
          : Effect.void,
      ),
    );
    yield* Effect.raceFirst(respond, Deferred.await(call.cancelled)).pipe(
      Effect.ignore,
      Effect.forkIn(callbacks),
    );
  });
  const invalidParams = { error: { code: -32602, message: "Invalid reverse request parameters" } };
  const dispatch = Effect.fnUntraced(function* ({ method, params, id }: WorkerCall) {
    switch (method) {
      case "interaction/requestPermission":
        if (!isPermissionRequestParams(params)) break;
        return yield* handle(
          id,
          method,
          params,
          Effect.suspend(() => handlers.onRequestPermission(params, id)),
        );
      case "interaction/requestUserInput":
        if (!isUserInputParams(params)) break;
        return yield* handle(
          id,
          method,
          params,
          Effect.suspend(() => handlers.onRequestUserInput(params, id)),
        );
      case "interaction/requestProviderRuntimeHeaders":
        if (!isRuntimeHeadersParams(params)) break;
        return yield* handle(
          id,
          method,
          params,
          Effect.suspend(() => handlers.onRequestProviderRuntimeHeaders(params)),
        );
      case "session/requestRuntimePreferences":
        if (!isRuntimePreferencesParams(params)) break;
        return yield* handle(
          id,
          method,
          params,
          Effect.suspend(
            () =>
              handlers.onRequestRuntimePreferences?.(params) ??
              Effect.succeed({
                nativeSearchEnhancementsEnabled: false,
                askUserQuestionAutoResolutionEnabled: false,
              }),
          ),
        );
      case "session/readReplyLanguage":
        if (!isSessionId(params)) break;
        return yield* handle(
          id,
          method,
          params,
          Effect.suspend(
            () => handlers.onReadReplyLanguage?.() ?? Effect.succeed({ language: null }),
          ),
        );
      default:
        return yield* send({
          id,
          error: { code: -32601, message: "Method not supported by host" },
        });
    }
    yield* send({ id, ...invalidParams });
  });
  const publish = Effect.fnUntraced(function* (
    frame: Exclude<Extract<typeof Frame.Type, { method: string }>, WorkerCall>,
  ) {
    const { method, params } = frame;
    const trace = frame.trace === undefined ? {} : { trace: frame.trace };
    switch (method) {
      case "interaction/providerRuntimeHeadersCancelled":
        if (!isCancelHeaders(params)) break;
        yield* cancel(
          reverseByKey.get(
            keyFor([
              "interaction/requestProviderRuntimeHeaders",
              params.sessionId,
              params.requestId,
            ]),
          ),
        );
        return yield* Queue.offer(notifications, { method, params, ...trace });
      case "session/event":
        if (!isZCodeSessionEvent(params)) break;
        if (params.type === "permission.resolved" || params.type === "userInput.resolved") {
          const requestId = params.payload?.requestId;
          if (typeof requestId === "string") {
            yield* cancel(
              reverseByKey.get(
                keyFor(["interaction/requestPermission", params.sessionId, requestId]),
              ),
            );
            yield* cancel(
              reverseByKey.get(
                keyFor(["interaction/requestUserInput", params.sessionId, requestId]),
              ),
            );
          }
        }
        return yield* Queue.offer(notifications, { method, params, ...trace });
      case "state.updated":
        if (!isStateUpdated(params)) break;
        return yield* Queue.offer(notifications, { method, params, ...trace });
      case "process/exit":
        if (!isProcessExit(params)) break;
        return yield* Queue.offer(notifications, { method, params, ...trace });
      default:
        return yield* Queue.offer(notifications, { ...frame, unrecognized: true });
    }
    return yield* Queue.offer(notifications, { ...frame, unrecognized: true });
  });
  const parseJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
  const route = Effect.fnUntraced(function* (line: string) {
    // Non-JSON diagnostic lines on stdout (e.g. startup warnings) are ignored so they do not kill a live session.
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || Option.isNone(parseJsonLine(trimmed))) {
      stderrTail = (stderrTail + "\n" + trimmed.slice(-1024)).slice(-4096);
      return;
    }
    const frame = yield* decodeLine(line).pipe(
      Effect.mapError((cause) => new ZCodeRpcError({ operation: "decode", cause })),
    );
    if ("method" in frame) {
      if ("id" in frame) yield* dispatch(frame);
      else yield* publish(frame);
    } else {
      const request = pending.get(frame.id);
      if (request) {
        const { method, waiter } = request;
        if ("error" in frame)
          yield* Deferred.fail(
            waiter,
            new ZCodeRpcError({ operation: method, code: frame.error.code, cause: frame.error }),
          );
        else yield* Deferred.succeed(waiter, frame.result);
      }
    }
  });
  const stdout = yield* transport.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.length !== 0),
    Stream.mapError((cause) => new ZCodeRpcError({ operation: "read", cause })),
    Stream.runForEach(route),
    Effect.forkIn(io),
  );
  const stderr = yield* transport.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + chunk.slice(-4096)).slice(-4096);
      }),
    ),
    Effect.ignore,
    Effect.forkIn(io),
  );
  const exited = yield* Effect.cached(
    transport.exitCode.pipe(
      Effect.mapError((cause) => new ZCodeRpcError({ operation: "exit", cause })),
    ),
  );
  // A process can exit before Node delivers its final pipe data. Inherited pipes can also outlive it.
  yield* Effect.gen(function* () {
    const code = yield* Effect.raceFirst(
      exited,
      Fiber.join(stdout).pipe(
        Effect.andThen(
          exited.pipe(
            Effect.timeoutOrElse({ duration: gracePeriod, orElse: () => Effect.undefined }),
          ),
        ),
      ),
    );
    yield* Effect.all([Fiber.join(stdout), Fiber.join(stderr)], { concurrency: "unbounded" }).pipe(
      Effect.timeoutOption(gracePeriod),
    );
    yield* settle(
      new ZCodeRpcError({
        operation: "exit",
        ...(code === undefined ? {} : { exitCode: code }),
        cause: { stderrTail },
      }),
    );
  }).pipe(Effect.catch(settle), Effect.ensuring(Scope.close(io, Exit.void)), Effect.forkIn(scope));
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.encodeText,
    Stream.run(transport.stdin),
    Effect.catch((cause) => settle(new ZCodeRpcError({ operation: "write", cause }))),
    Effect.forkIn(io),
  );

  const close = yield* Effect.cached(
    Effect.gen(function* () {
      yield* settle(new ZCodeRpcError({ operation: "close" }));
      const code = yield* exited.pipe(
        Effect.timeoutOption(gracePeriod),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(code)) yield* transport.terminate.pipe(Effect.ignore);
      yield* Scope.close(io, Exit.void);
    }).pipe(Effect.uninterruptible),
  );
  yield* Scope.addFinalizer(scope, close);

  const request = Effect.fn("ZCodeAppServer.request")(function* <T>(
    method: string,
    params: unknown,
    result: Schema.Decoder<T>,
  ): Effect.fn.Return<T, ZCodeRpcError> {
    const waiter = yield* Deferred.make<unknown, ZCodeRpcError>();
    if (terminal) return yield* terminal;
    const id = nextId++;
    pending.set(id, { method, waiter });
    return yield* send({ id, method, params }).pipe(
      Effect.andThen(Deferred.await(waiter)),
      Effect.filterOrFail(
        Schema.is(result),
        () => new ZCodeRpcError({ operation: method, reason: "invalid_result" }),
      ),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });
  return {
    runtimeCapabilities: () => request("runtime/capabilities", {}, Capabilities),
    updateAccountConfig: (params: ZCodeAccountConfigParams) =>
      request("provider/updateAccountConfig", params, AccountConfigResult),
    refreshRegistry: (reason: string) => request("provider/refreshRegistry", { reason }, Refreshed),
    createSession: (params: ZCodeCreateSessionParams) =>
      request("session/create", params, ZCodeSessionSnapshot),
    resumeSession: (params: ZCodeResumeSessionParams) =>
      request("session/resume", params, ZCodeSessionSnapshot),
    subscribeSession: (params: ZCodeSubscribeSessionParams) =>
      request("session/subscribe", params, SubscribeResult),
    sendMessage: (params: ZCodeSendMessageParams) => request("session/send", params, SendAck),
    stopSession: (sessionId: string) => request("session/stop", { sessionId }, Stopped),
    forkSession: (params: SessionMutation & { readonly target?: HistoryTarget }) =>
      request("session/fork", params, ForkResult),
    compactSession: (
      params: SessionMutation & { readonly inputId?: string; readonly instructions?: string },
    ) => request("session/compact", params, CompactResult),
    setModel: (
      params: SessionMutation & {
        readonly model: ZCodeModelSelection;
        readonly persistAsWorkspaceLastUsed?: boolean;
      },
    ) => request("session/setModel", params, ZCodeSessionSnapshot),
    setThoughtLevel: (
      params: SessionMutation & {
        readonly thoughtLevel?: string;
        readonly persistAsWorkspaceLastUsed?: boolean;
      },
    ) => request("session/setThoughtLevel", params, ZCodeSessionSnapshot),
    setMode: (params: SessionMutation & { readonly mode: ZCodeMode }) =>
      request("session/setMode", params, ZCodeSessionSnapshot),
    closeSession: (params: {
      readonly sessionId: string;
      readonly expectedPersistence?: Persistence;
    }) =>
      request("session/close", params, Closed).pipe(
        Effect.tap(
          Effect.fnUntraced(function* (result) {
            if (result.closed) {
              for (const call of reverseById.values()) {
                if (call.sessionId === params.sessionId) yield* cancel(call);
              }
            }
          }),
        ),
      ),
    replyReverseRequest,
    errorReverseRequest,
    replyToReverseRequest: replyReverseRequest,
    failReverseRequest,
    notifications: Stream.fromQueue(notifications),
    close,
  };
});
export type ZCodeAppServerConnection = Effect.Success<
  ReturnType<typeof makeZCodeAppServerConnection>
>;

export interface ZCodeAppServerSpawnOptions {
  readonly command: string;
  /** Arguments before app-server --stdio, e.g. the absolute CLI script for a Node executable. */
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}
export const spawnZCodeAppServerConnection = Effect.fn("ZCodeAppServer.spawn")(function* (
  options: ZCodeAppServerSpawnOptions,
  handlers: ZCodeReverseRequestHandlers,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(options.command, [...(options.args ?? []), "app-server", "--stdio"], {
        cwd: options.cwd,
        env: options.env,
        extendEnv: false,
        stdin: { stream: "pipe", endOnDone: true },
        forceKillAfter: gracePeriod,
      }),
    )
    .pipe(Effect.mapError((cause) => new ZCodeRpcError({ operation: "spawn", cause })));
  return yield* makeZCodeAppServerConnection(
    { ...child, terminate: child.kill({ forceKillAfter: gracePeriod }) },
    handlers,
  );
});
