import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isProviderCommand } from "./runOutput.ts";

type PromptMessage = Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments">;

export function isMemoryEligiblePromptMessage(message: PromptMessage): boolean {
  return !isSlashCommandMessage(message) && !isProviderCommand(message);
}

export function hasEarlierMemoryPrompt(
  projection: {
    readonly omittedCompletedRuns: boolean;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId">>;
    readonly messages: ReadonlyArray<
      PromptMessage & Pick<OrchestrationV2ConversationMessage, "id">
    >;
  },
  ordinal: number,
  deliveredRunIds: () => ReadonlySet<OrchestrationV2Run["id"]>,
): boolean {
  if (projection.omittedCompletedRuns) return true;
  return projection.runs.some((run) => {
    if (run.ordinal >= ordinal || !deliveredRunIds().has(run.id)) return false;
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return message !== undefined && isMemoryEligiblePromptMessage(message);
  });
}

export const PROJECT_MEMORY_FIRST_MESSAGE_PROMPT = [
  "[Sunbringer project memory]",
  "When implementing features or fixing bugs in this project, first call Sunbringer's MCP tool `sunbringer_project_memory_read` (find it via `tool_search` if your harness defers Sunbringer MCP tools) to read Sunbringer's managed cross-session `Memory.md` and avoid repeating known pitfalls or regressions.",
  "Do not confuse it with any `Memory.md` file inside the repository itself.",
  "Each entry includes a source thread link and `threadId`; call `sunbringer_thread_read` with that `threadId` if you need deeper historical context.",
].join("\n");

export function withProjectMemoryPrompt(input: {
  readonly enabled: boolean;
  readonly opensThread: boolean;
  readonly thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "delegatedFrom" | "lineage">;
  readonly message: PromptMessage;
  readonly text: string;
}): string {
  if (
    !input.enabled ||
    !input.opensThread ||
    input.thread.forkedFrom !== null ||
    input.thread.delegatedFrom != null ||
    input.thread.lineage.relationshipToParent === "subagent" ||
    input.thread.lineage.sideChat === true ||
    !isMemoryEligiblePromptMessage(input.message)
  ) {
    return input.text;
  }
  return input.text.length === 0
    ? PROJECT_MEMORY_FIRST_MESSAGE_PROMPT
    : `${PROJECT_MEMORY_FIRST_MESSAGE_PROMPT}\n\n${input.text}`;
}
