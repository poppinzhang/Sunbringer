import type { RunId } from "@t3tools/contracts/baseSchemas";

// A leaf module: Orchestrator.ts cannot import AutoDispatchFailover.ts without a cycle through
// ThreadManagementService.
export const autoDispatchFailoverEffectId = (runId: RunId): string =>
  `effect:auto-dispatch-failover:${runId}`;
