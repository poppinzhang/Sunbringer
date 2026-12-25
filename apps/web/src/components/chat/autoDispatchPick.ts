import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ThreadHistoryMeta } from "@t3tools/client-runtime/state/threads";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isCompactionCommandMessage, parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

export interface ProviderModelPickOptions {
  readonly focusComposer?: boolean;
  /** Replaces the options the model would carry over, as a pick from the Sunbringer tab does. */
  readonly modelOptions?: NonNullable<ModelSelection["options"]>;
}

type AgentModel = Pick<ModelSelection, "instanceId" | "model">;
type LoadedHistory = Pick<ThreadHistoryMeta, "gaps" | "hasMoreHistory" | "topSeam">;

const NO_AGENTS: ReadonlyArray<ModelSelection> = [];

type AutoDispatchPick = ModelSelection | null | undefined;

const SavedPick = Schema.fromJsonString(Schema.NullOr(ModelSelection));
const decodeSavedPick = Schema.decodeUnknownOption(SavedPick);
const encodeSavedPick = Schema.encodeSync(SavedPick);
const savedPickKey = (threadId: string) => `sunbringer:auto-dispatch-pick:${threadId}`;

function readSavedPick(threadId: string): AutoDispatchPick {
  try {
    return Option.getOrUndefined(decodeSavedPick(sessionStorage.getItem(savedPickKey(threadId))));
  } catch {
    return undefined;
  }
}

function savePick(threadId: string, pick: AutoDispatchPick): void {
  try {
    if (pick === undefined) sessionStorage.removeItem(savedPickKey(threadId));
    else sessionStorage.setItem(savedPickKey(threadId), encodeSavedPick(pick));
  } catch {
    // Without storage the pick lasts until the page reloads.
  }
}

/**
 * What the composer last picked in this app session, by thread id: an orchestrator agent from the
 * Sunbringer tab, `null` for a model outside auto dispatch, or `undefined` before any pick, when
 * the thread's messages decide. A draft keeps its thread id when it is sent, so the pick survives
 * the first message. Drafts and unsaved message edits outlive a reload, so the pick does too.
 */
export const autoDispatchPickAtom = Atom.family((threadId: string) =>
  Atom.writable<AutoDispatchPick, AutoDispatchPick>(
    () => readSavedPick(threadId),
    (ctx, pick) => {
      savePick(threadId, pick);
      ctx.setSelf(pick);
    },
  ).pipe(Atom.keepAlive),
);

export const isSameAgent = (left: AgentModel, right: AgentModel) =>
  left.instanceId === right.instanceId && left.model === right.model;

/**
 * Whether the user wrote this message in a composer, so a missing auto dispatch flag means they had
 * left it. Agents, the server, question answers, Resume and the goal and compact buttons also send
 * `user` messages, and never flag them.
 */
function isComposerMessage(
  message: ThreadStructure["messages"][number],
  run: ThreadStructure["runs"][number],
): boolean {
  const goal = parseGoalCommand(message);
  const isResume = run.manualContinuationOfRunId !== undefined && run.userMessageId === message.id;
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    !message.id.startsWith("async-answer:") &&
    !isCompactionCommandMessage(message) &&
    (goal === null || goal.type === "set") &&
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
    .toReversed()
    .toSorted(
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
 * The agents auto dispatch offers in a thread, empty while it is off: the orchestrator's list, and
 * the agent the thread already runs on after that agent left the list.
 */
export function autoDispatchAgentsForThread(
  settings: Pick<UnifiedSettings, "autoDispatchEnabled" | "autoDispatch">,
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
