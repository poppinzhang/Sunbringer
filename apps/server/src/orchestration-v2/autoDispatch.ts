import {
  AUTO_DISPATCH_TASK_GROUPS,
  type AutoDispatchSettings,
  type AutoDispatchTaskGroup,
  type OrchestrationMessageContext,
  type OrchestratorMcpListTaskGroupsResult,
} from "@t3tools/contracts";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isProviderCommand } from "./runOutput.ts";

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
  "Start subtasks that do not depend on each other together, so they run in parallel. Start a subtask that needs another's result only after that result arrives.",
  "When every subtask is done, give the user the combined result. A request with no work to hand off, such as a question you can answer now, needs no subtask.",
].join("\n");

/**
 * The text a provider reads for a message, with the request to split it up after the user's own
 * words when they sent it through auto dispatch. A command the provider parses stays as sent.
 */
export const withAutoDispatchPrompt = (
  message: {
    readonly role: string;
    readonly text: string;
    readonly attachments?: ReadonlyArray<unknown> | undefined;
    readonly context?: Pick<OrchestrationMessageContext, "autoDispatch"> | undefined;
  },
  text: string,
): string =>
  message.context?.autoDispatch !== true ||
  isSlashCommandMessage(message) ||
  isProviderCommand(message)
    ? text
    : `${text}\n\n${AUTO_DISPATCH_PROMPT}`;
