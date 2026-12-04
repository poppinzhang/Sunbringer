import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

export function useProjectNoteAccess(environmentId: EnvironmentId) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectNotes === true,
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useAtomValue(projectEnvironment.saveNote.permissionAtom(environmentId));
  return { canRead: supported && canRead, canWrite: supported && canWrite };
}

export function readProjectNote(environmentId: EnvironmentId, projectId: ProjectId) {
  const atom = projectEnvironment.readNote({ environmentId, input: { projectId } });
  appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }),
  );
}

export function saveProjectNote(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  content: string,
  expectedRevision: number,
) {
  return Effect.runPromise(
    projectEnvironment.saveNote.run(appAtomRegistry, {
      environmentId,
      input: { projectId, content, expectedRevision },
    }),
  );
}
