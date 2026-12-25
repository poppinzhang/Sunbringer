import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const MiniMaxCodeProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  threads: { ...AcpProviderCapabilities.threads, canForkThread: true, canRollbackThread: false },
  tools: { ...AcpProviderCapabilities.tools, supportsMcpTools: true },
  planning: { ...AcpProviderCapabilities.planning, emitsProposedPlan: true },
  runtimePolicy: { enforcement: "native" },
} satisfies OrchestrationV2ProviderCapabilities;
