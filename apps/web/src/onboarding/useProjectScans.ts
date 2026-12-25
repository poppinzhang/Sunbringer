import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import { useContext } from "react";

import { agentSessionScan } from "../state/agentSessions";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { formatEnvironmentQueryError } from "../state/query";

const scanAtom = (environmentId: EnvironmentId) => agentSessionScan({ environmentId, input: {} });
const projectScansAtom = environmentAtomList("web-project-scans", scanAtom);

const detectAtom = (environmentId: EnvironmentId) =>
  agentSessionScan({ environmentId, input: { detectOnly: true } });
const cliDetectionsAtom = environmentAtomList("web-agent-cli-detections", detectAtom);

/** Installed agent CLIs per environment. Unlike a project scan, this reads no agent history. */
export function useDetectedProviderDrivers(environmentIds: readonly EnvironmentId[]) {
  const results = useAtomValue(cliDetectionsAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map(
    (_, index) => AsyncResult.getOrElse(results[index]!, () => null)?.detectedProviderDrivers ?? [],
  );
}

export function useProjectScans(environmentIds: readonly EnvironmentId[]) {
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const results = useAtomValue(projectScansAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => {
    const result = results[index]!;
    return {
      environmentId,
      data: AsyncResult.getOrElse(result, () => null),
      error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
      isPending: result.waiting || result._tag === "Initial",
      refresh: () => registry.refresh(scanAtom(environmentId)),
    };
  });
}
