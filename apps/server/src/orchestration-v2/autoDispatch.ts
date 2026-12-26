import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AutoDispatchFallback } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpListTaskGroupsResult } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  AUTO_DISPATCH_TASK_GROUPS,
  type AutoDispatchSettings,
  type AutoDispatchTaskGroup,
} from "@t3tools/contracts/settings";
import { autoDispatchUsageWindow } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isProviderCommand } from "./runOutput.ts";

type AutoDispatchRefusalCode = "provider_unavailable" | "model_unavailable";

type AutoDispatchCandidateRefusal = {
  readonly candidate: ModelSelection;
  readonly code: AutoDispatchRefusalCode;
  readonly message: string;
};

function describeUsageRefusal(
  window: Pick<ServerProviderUsageWindow, "label" | "usedPercent">,
  minRemainingPercent: number,
): string {
  const used = window.usedPercent ?? 0;
  if (used >= 100) {
    return `${window.label} usage limit is exhausted (100% used).`;
  }
  const remaining = Math.floor(1000 - used * 10) / 10;
  const formatted = remaining === 0 ? "<0.1" : String(remaining);
  return `${window.label} usage limit has ${formatted}% remaining (minimum ${minRemainingPercent}%).`;
}

export function formatAutoDispatchRefusals(
  group: AutoDispatchTaskGroup,
  refusals: ReadonlyArray<AutoDispatchCandidateRefusal>,
): string {
  const details = refusals
    .map(({ candidate, message }) => `${candidate.instanceId}/${candidate.model}: ${message}`)
    .join(" ");
  return `Auto dispatch has no agent that can run a ${group} task. ${details}`;
}

/**
 * Picks the first runnable candidate whose usage stays at or above `minRemainingPercent`.
 * Known below-threshold or exhausted candidates are skipped and never used as a last resort;
 * unknown usage data stays eligible, and so do spendable credits when `allowCredits` is set.
 */
export const pickAutoDispatchCandidate = Effect.fn("autoDispatch.pickCandidate")(function* <
  T,
  E,
  R,
>(input: {
  readonly candidates: ReadonlyArray<ModelSelection>;
  readonly minRemainingPercent: number;
  readonly now: number;
  readonly skipUsageCheck?: boolean;
  /** Runs a candidate past the usage floor when it has paid credits to spend. */
  readonly allowCredits?: boolean;
  readonly checkCandidate: (candidate: ModelSelection) => Effect.Effect<
    | {
        readonly resolved: T;
        readonly provider: ServerProvider;
        readonly model: string;
      }
    | { readonly code: AutoDispatchRefusalCode; readonly message: string },
    E,
    R
  >;
}) {
  const refusals: Array<AutoDispatchCandidateRefusal> = [];
  for (let index = 0; index < input.candidates.length; index++) {
    const candidate = input.candidates[index]!;
    const checked = yield* input.checkCandidate(candidate);
    if ("code" in checked) {
      refusals.push({ candidate, code: checked.code, message: checked.message });
      continue;
    }
    const blockingWindow =
      input.skipUsageCheck === true
        ? undefined
        : autoDispatchUsageWindow(
            checked.provider,
            input.now,
            checked.model,
            input.minRemainingPercent,
            input.allowCredits === true,
          );
    if (blockingWindow !== undefined) {
      refusals.push({
        candidate,
        code: "provider_unavailable",
        message: describeUsageRefusal(blockingWindow, input.minRemainingPercent),
      });
      continue;
    }
    const remaining = input.candidates.slice(index + 1);
    return {
      selected: {
        resolved: checked.resolved,
        fallback: {
          remaining,
          minRemainingPercent: input.minRemainingPercent,
          ...(input.allowCredits ? { allowCredits: true } : {}),
        } satisfies OrchestrationV2AutoDispatchFallback,
      },
      refusals,
    };
  }
  return { selected: undefined, refusals };
});

const TASK_GROUP_DESCRIPTIONS: Readonly<Record<AutoDispatchTaskGroup, string>> = {
  coding: "Writing, editing, and debugging code.",
  uiDesign: "Designing interfaces, layouts, and visual styles.",
  writing: "Writing docs, reports, and other text.",
  imageProcessing: "Creating, editing, and analyzing images.",
  modeling: "Building 3D, data, and system models.",
  supervision: "Reviewing the work of other tasks and checking their results.",
  costOptimization: "Simple tasks that a cheaper model can take.",
  other: "Tasks that fit no other group.",
};

/**
 * The kinds of work an agent can split a task into: the groups the user gave models, and `other`,
 * which takes the rest. A group with no model is left out because its tasks run as `other`.
 */
export const dispatchableTaskGroups = (settings: {
  readonly autoDispatchEnabled: boolean;
  readonly autoDispatch: AutoDispatchSettings;
}): OrchestratorMcpListTaskGroupsResult => ({
  autoDispatch: settings.autoDispatchEnabled,
  groups: AUTO_DISPATCH_TASK_GROUPS.filter(
    (group) =>
      group === "other" ||
      (settings.autoDispatchEnabled && settings.autoDispatch[group].length > 0),
  ).map((group) => ({ group, description: TASK_GROUP_DESCRIPTIONS[group] })),
});

export const AUTO_DISPATCH_PROMPT = [
  "[Sunbringer: the user sent this through auto dispatch.]",
  "Split the request above into subtasks by kind of work. Call `list_task_groups` for the kinds this project handles, then start each subtask with `delegate_task`, passing its kind as `group`.",
  "If unresolved product, interaction, or architecture trade-offs would materially change the result, ask the user before delegating implementation or change subtasks.",
  "Start subtasks that do not depend on each other together, so they run in parallel. Start a subtask that needs another's result only after that result arrives.",
  "When every subtask is done, give the user the combined result. A request with no work to hand off, such as a question you can answer now, needs no subtask.",
].join("\n");

/** For a thread that already ran subtasks: the request may continue one instead of starting anew. */
export const AUTO_DISPATCH_FOLLOW_UP_PROMPT = [
  "[Sunbringer: the user sent this through auto dispatch. This thread already ran subtasks.]",
  "If the user's reply answers a blocked subtask's pending question, submit it with `sunbringer_pending_request` (`action: \"respond\"`) instead of `sunbringer_thread_send`.",
  "For each part of the request above, decide whether it continues an earlier subtask or is new work.",
  "Continue an earlier subtask when the request corrects or extends that subtask's own work and is the same kind of work. Send to its child thread with `sunbringer_thread_send`: `threadId` is the `childThreadId` that `delegate_task` returned. The child remembers its own work but sees nothing of this thread. Give it the user's new request and any result or decision from here that it needs.",
  "Start a new subtask for work of another kind, or work no earlier subtask did. Call `list_task_groups`, then `delegate_task` with the kind as `group`. A new child sees only `task`. Put everything it needs there, including the earlier results it builds on.",
  "Start work that does not depend on other work together, so it runs in parallel. Start work that needs another's result only after that result arrives.",
  "When all of it is done, give the user the combined result. A request with no work to hand off, such as a question you can answer now, needs no subtask.",
].join("\n");

type DispatchedMessage = {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly context?: Pick<OrchestrationMessageContext, "autoDispatch"> | undefined;
};

/** Whether the provider is asked to hand this message's work to subtasks. A command it parses stays as sent. */
export const isAutoDispatched = (message: DispatchedMessage): boolean =>
  message.context?.autoDispatch === true &&
  !isSlashCommandMessage(message) &&
  !isProviderCommand(message);

/**
 * The text a provider reads for a message, with the request to hand its work to subtasks after the
 * user's own words when they sent it through auto dispatch. `hasSubtasks`: the thread has child
 * threads from earlier subtasks, so the request may continue one of them.
 */
export const withAutoDispatchPrompt = (
  message: DispatchedMessage,
  text: string,
  hasSubtasks: boolean,
): string =>
  isAutoDispatched(message)
    ? `${text}\n\n${hasSubtasks ? AUTO_DISPATCH_FOLLOW_UP_PROMPT : AUTO_DISPATCH_PROMPT}`
    : text;
