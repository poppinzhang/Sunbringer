import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { autoDispatchPickAtom } from "../components/chat/autoDispatchPick";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  resolveAutoDispatchDefaultAgent,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(projectRef.environmentId) ?? [];
  const projectSettings = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
    : null;
  const configuredSelection = projectSettings
    ? projectSettings.defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const autoDispatchAgent =
    configuredSelection || !projectSettings
      ? null
      : resolveAutoDispatchDefaultAgent(providers, projectSettings, projectRef.projectId);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      configuredSelection ??
      (autoDispatchAgent ||
      useComposerDraftStore.getState().stickyActiveProvider !== null ||
      !settings
        ? null
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const selection = resolution.fallback
    ? resolution.selection
    : (configuredSelection ?? autoDispatchAgent);
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
  const threadId = store.getDraftSession(draftId)?.threadId;
  if (threadId) appAtomRegistry.set(autoDispatchPickAtom(threadId), autoDispatchAgent);
}
