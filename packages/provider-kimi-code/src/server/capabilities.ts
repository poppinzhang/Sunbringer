import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

// Kimi's session/fork keeps the source thread's cwd and MCP servers, so disable native fork
// and let orchestration use portable context handoff instead.
export const KimiCodeProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
    supportsRuntimeModeSwitchOnResume: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  tools: { ...AcpProviderCapabilities.tools, supportsMcpTools: true },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;
