import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { setAutoDispatchAgent } from "@t3tools/client-runtime/auto-dispatch";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { AutoDispatchGroup } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useRef, useState } from "react";
import { View } from "react-native";

import { groupByProvider } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { autoDispatchPickerModels } from "./autoDispatchSettings.logic";
import { autoDispatchAgentSavesAtom } from "./AutoDispatchSettingsSections";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

/** Picks the model of one agent in a group, or of a new one, and sets the options it runs with. */
export function SettingsAutoDispatchAgentRouteScreen({
  route,
}: StaticScreenProps<{
  readonly group: AutoDispatchGroup;
  /** Null adds an agent. */
  readonly index: number | null;
}>) {
  const { group, index } = route.params;
  const navigation = useNavigation();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected
      ? (projectGroups
          .find((entry) => entry.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? [])
      : null,
  );
  const writeSettings = useSettingsWriter();
  // The group as last picked here, so a second change builds on the first while that one saves.
  const [draft, setDraft] = useState<ReadonlyArray<ModelSelection> | null>(null);
  const latestSave = useRef(0);
  const target = targets[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  if (!target) return <View className="flex-1 bg-sheet" />;

  const saved = target.settings.autoDispatch[group];
  const agents = draft ?? saved;
  const agent = index === null ? null : (agents[index] ?? null);
  // A group holds each model once, so the picker leaves out the models its other rows hold.
  const models = autoDispatchPickerModels(
    config,
    target.projectId,
    agent,
    saved.filter((_, position) => position !== index),
  );

  const save = (next: ModelSelection) => {
    const nextAgents = setAutoDispatchAgent(agents, index, next);
    const turn = latestSave.current + 1;
    latestSave.current = turn;
    setDraft(nextAgents);
    appAtomRegistry.update(autoDispatchAgentSavesAtom, (count) => count + 1);
    void writeSettings(targets, (current) =>
      planMobileScopedSettingsPatch(current, projectSelected, {
        autoDispatch: { [group]: nextAgents },
      }),
    ).finally(() => {
      appAtomRegistry.update(autoDispatchAgentSavesAtom, (count) => count - 1);
      if (latestSave.current === turn) setDraft(null);
    });
  };

  return (
    <ThreadSettingsPickerScreen
      environmentId={target.environment.environmentId}
      projectId={target.projectId}
      cwd={null}
      providerGroups={groupByProvider(models)}
      selectedModel={agent}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={({ selection }) =>
        save(pickModelSelection(agent, selection.instanceId, selection.model))
      }
      onUpdateOptionSelections={(options) => {
        if (agent) save(createModelSelection(agent.instanceId, agent.model, options));
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
