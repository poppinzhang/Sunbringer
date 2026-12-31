import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isCompactionCommandMessage, parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import {
  type AutoDispatchTaskGroup,
  MAX_AUTO_DISPATCH_GROUP_AGENTS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { msg, type Msg } from "gt-i18n";

import type { ThreadStructure } from "./state/models.ts";
import type { ThreadHistoryMeta } from "./state/threads.ts";

type AgentModel = Pick<ModelSelection, "instanceId" | "model">;
type LoadedHistory = Pick<ThreadHistoryMeta, "gaps" | "hasMoreHistory" | "topSeam">;

const NO_AGENTS: ReadonlyArray<ModelSelection> = [];

export const isSameAgent = (left: AgentModel, right: AgentModel) =>
  left.instanceId === right.instanceId && left.model === right.model;

interface MessageBody {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}

/** Whether a user's message is a prompt, not the text a goal or compact button sends. */
function isPrompt({ text, attachments }: MessageBody): boolean {
  const goal = parseGoalCommand({ text, attachments });
  return (
    !isCompactionCommandMessage({ role: "user", text, attachments }) &&
    (goal === null || goal.type === "set")
  );
}

/**
 * Whether the user wrote this message in a composer, so a missing auto dispatch flag means they had
 * left it. Agents, the server, question answers, Resume and the goal and compact buttons also send
 * `user` messages, and never flag them.
 */
function isComposerMessage(
  message: ThreadStructure["messages"][number],
  run: ThreadStructure["runs"][number],
): boolean {
  const isResume = run.manualContinuationOfRunId !== undefined && run.userMessageId === message.id;
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    !message.id.startsWith("async-answer:") &&
    isPrompt(message) &&
    !isResume
  );
}

/** Whether the loaded history leaves out rows below `ordinal`, or below an item it lacks. */
function skipsRowsAfter(history: LoadedHistory, ordinal: number | undefined): boolean {
  const seams = [
    ...(history.gaps ?? []),
    ...(history.hasMoreHistory && history.topSeam ? [history.topSeam] : []),
  ];
  return seams.some((seam) => ordinal === undefined || seam.ordinal > ordinal);
}

/**
 * The agent the user's last message in the thread was auto dispatched to, or null when it was sent
 * without auto dispatch or is not known. Read from that message's run: the thread's own selection
 * already names the new model once any client changes it. Goes by send time, because a steer joins
 * a run older than the ones queued behind it.
 */
export function autoDispatchedThreadAgent(
  thread: Pick<ThreadStructure, "messages" | "runs" | "turnItems">,
  history: LoadedHistory,
  latestUserAuthoredMessageAt: string | null | undefined,
): ModelSelection | null {
  const newestFirst = thread.messages
    .filter((message) => message.role === "user")
    .reverse()
    .sort(
      (left, right) =>
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    );
  for (const message of newestFirst) {
    const run = thread.runs.find((candidate) => candidate.id === message.runId);
    // A loaded thread leaves out the runs of rewound messages and of ones removed from the queue.
    if (run === undefined || run.status === "rolled_back") continue;
    const item = thread.turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === message.id,
    );
    const inputIntent = item?.type === "user_message" ? item.inputIntent : "queued_turn";
    // A restart during worktree setup also cancels a run before it starts, but its message stays.
    const removedFromQueue =
      run.status === "cancelled" && run.startedAt === null && inputIntent === "queued_turn";
    if (removedFromQueue) continue;
    if (message.context?.autoDispatch !== true) {
      if (isComposerMessage(message, run)) return null;
      continue;
    }
    // A long thread loads only part of its rows, and a later message of the user may be missing.
    const isUsersLatest =
      latestUserAuthoredMessageAt != null &&
      DateTime.toEpochMillis(message.updatedAt) >= Date.parse(latestUserAuthoredMessageAt);
    return isUsersLatest || !skipsRowsAfter(history, item?.ordinal) ? run.modelSelection : null;
  }
  return null;
}

/**
 * As `autoDispatchedThreadAgent`, for messages this client sent that the thread does not show yet,
 * in send order. Undefined when none of them settles it, so the thread's own messages decide.
 */
export function autoDispatchedPendingAgent(
  messages: ReadonlyArray<
    MessageBody & {
      readonly context?: OrchestrationMessageContext | undefined;
      readonly modelSelection?: ModelSelection | undefined;
    }
  >,
): ModelSelection | null | undefined {
  const latest = messages.findLast(
    (message) => message.context?.autoDispatch === true || isPrompt(message),
  );
  if (latest === undefined) return undefined;
  return latest.context?.autoDispatch === true ? (latest.modelSelection ?? null) : null;
}

/**
 * The agents auto dispatch offers in a thread, empty while it is off: the orchestrator's list, and
 * the agent the thread already runs on after that agent left the list.
 */
export function autoDispatchAgentsForThread(
  settings: Pick<ServerSettings, "autoDispatchEnabled" | "autoDispatch">,
  threadAgent: ModelSelection | null,
): ReadonlyArray<ModelSelection> {
  if (!settings.autoDispatchEnabled) return NO_AGENTS;
  const { orchestrator } = settings.autoDispatch;
  return threadAgent === null || orchestrator.some((agent) => isSameAgent(agent, threadAgent))
    ? orchestrator
    : [...orchestrator, threadAgent];
}

/** The agent the thread's next message is auto dispatched to, while the composer still shows it. */
export function activeAutoDispatchAgent(
  pick: ModelSelection | null | undefined,
  threadAgent: ModelSelection | null,
  agents: ReadonlyArray<ModelSelection>,
  shown: AgentModel,
): ModelSelection | null {
  const picked = pick === undefined ? threadAgent : pick;
  if (picked === null || !isSameAgent(picked, shown)) return null;
  return agents.find((agent) => isSameAgent(agent, picked)) ?? null;
}

/** Marks a message sent to the auto dispatch orchestrator; the server then asks it to split the work up. */
export function withAutoDispatch(
  context: OrchestrationMessageContext | undefined,
  autoDispatch: boolean,
): OrchestrationMessageContext | undefined {
  return autoDispatch ? { version: 1, records: [], ...context, autoDispatch: true } : context;
}

/** A group with `next` at `index`, or added at the end, up to the most agents a group can hold. */
export function setAutoDispatchAgent(
  agents: ReadonlyArray<ModelSelection>,
  index: number | null,
  next: ModelSelection,
): ReadonlyArray<ModelSelection> {
  if (index !== null && index < agents.length)
    return agents.map((agent, position) => (position === index ? next : agent));
  return agents.length < MAX_AUTO_DISPATCH_GROUP_AGENTS ? [...agents, next] : agents;
}

export function moveAutoDispatchAgent(
  agents: ReadonlyArray<ModelSelection>,
  index: number,
  direction: -1 | 1,
): ReadonlyArray<ModelSelection> {
  const next = [...agents];
  const [moved] = next.splice(index, 1);
  if (moved) next.splice(index + direction, 0, moved);
  return next;
}

export const AUTO_DISPATCH_TASK_GROUP_COPY: Readonly<
  Record<AutoDispatchTaskGroup, { title: string | Msg; description: string }>
> = {
  coding: {
    title: msg({ context: "auto dispatch model group" })`Coding`,
    description: msg("Writes, edits, and debugs code."),
  },
  uiDesign: {
    title: msg({ context: "auto dispatch model group" })`UI design`,
    description: msg("Designs interfaces, layouts, and visual styles."),
  },
  writing: {
    title: msg({ context: "auto dispatch model group" })`Writing`,
    description: msg("Writes docs, reports, and other text."),
  },
  imageProcessing: {
    title: msg({ context: "auto dispatch model group" })`Image processing`,
    description: msg("Creates, edits, and analyzes images."),
  },
  modeling: {
    title: msg({ context: "auto dispatch model group" })`Modeling`,
    description: msg("Builds 3D, data, and system models."),
  },
  supervision: {
    title: msg({ context: "auto dispatch model group" })`Supervision`,
    description: msg("Reviews the work of other agents and checks the results."),
  },
  costOptimization: {
    title: msg({ context: "auto dispatch model group" })`Cost optimization`,
    description: msg("Takes simple tasks to keep costs down."),
  },
  other: {
    title: msg({ context: "auto dispatch model group" })`Other tasks`,
    description: msg("Takes tasks that fit no other group."),
  },
};
