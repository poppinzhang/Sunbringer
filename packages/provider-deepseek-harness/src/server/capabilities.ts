import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

/**
 * Capabilities `dsh --profile acp` genuinely supports: in-session model/reasoning switching,
 * HTTP MCP servers, one-shot permission prompts, and start-time native sandbox enforcement.
 * Forking, compaction, plan mode, structured questions, and subagent streams are absent over ACP.
 */
export const DeepSeekHarnessProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
    supportsRuntimeModeSwitchOnResume: false,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    canReadThreadSnapshot: false,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  planning: {
    ...AcpProviderCapabilities.planning,
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;
