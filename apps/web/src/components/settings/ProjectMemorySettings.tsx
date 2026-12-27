import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  modelSelectionsEqual,
  pickModelSelection,
} from "@t3tools/shared/model";
import { resolveProjectMemoryModelSelection } from "@t3tools/shared/serverSettings";
import { useNavigate } from "@tanstack/react-router";
import { getMessages, part, plural, T, useGT } from "gt-react";
import { useState } from "react";

import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { pendingScopedWritesAtom, type ScopedSettingsTarget } from "./scopedSettings";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ProjectMemorySettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedProjectMemoryEnabled = useScopedSettingsMixed(["projectMemoryEnabled"]);
  const { targets } = useSettingsScope();
  const showMemoryModel = settings.projectMemoryEnabled || mixedProjectMemoryEnabled;
  const hasAnyProjectOverrideEnabled = targets.some(hasMemoryToBuild);
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");

  return (
    <SettingsSection id="project-memory" title={gt`Cross-session project memory`}>
      <SettingsRow
        serverScoped
        settingKeys={["projectMemoryEnabled"]}
        {...setting("project-memory-enabled")}
        description={gt`Sunbringer keeps a Memory.md for each project with short task summaries, postmortems, and links to the source threads, and reminds new threads to check it. Threads from before you turn this on are left out until you build them below. Turning it off stops updates and reminders but keeps the existing memory.`}
        resetAction={
          settings.projectMemoryEnabled !== DEFAULT_UNIFIED_SETTINGS.projectMemoryEnabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset cross-session project memory to default`}
              onClick={() =>
                updateSettings({
                  projectMemoryEnabled: DEFAULT_UNIFIED_SETTINGS.projectMemoryEnabled,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["projectMemoryEnabled"]}
            checked={settings.projectMemoryEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ projectMemoryEnabled: Boolean(checked) })
            }
            aria-label={gt`Cross-session project memory`}
          />
        }
      />
      {showMemoryModel ? <ProjectMemoryModelRow /> : null}
      {showMemoryModel || hasAnyProjectOverrideEnabled ? (
        <ProjectMemoryBuildRow key={scopeKey} />
      ) : null}
    </SettingsSection>
  );
}

function ProjectMemoryModelRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const navigate = useNavigate();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedRawModel = useScopedSettingsMixed(["projectMemoryModelSelection"]);
  const { environment, connectedEnvironments, target, targets, configPending } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const projectId = target?.projectId ?? null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const [firstModel, ...otherModels] = targets.map((candidate) =>
    resolveProjectMemoryModelSelection(
      candidate.settings,
      providersByEnvironment.get(candidate.environmentId),
      candidate.projectId,
    ),
  );
  const mixedModel =
    mixedRawModel ||
    (firstModel !== undefined &&
      otherModels.some((model) => !modelSelectionsEqual(firstModel, model)));
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const { providers, entries } = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId,
    selections: [settings.projectMemoryModelSelection, settings.textGenerationModelSelection],
  });
  const selection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveProjectMemoryModelSelection(
        settings,
        providers,
        projectId,
      ),
    },
    providers,
    entries,
  );
  const instanceEntry = entries.find((entry) => entry.instanceId === selection.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(
    "projectMemoryModelSelection",
    settings,
    entries,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["projectMemoryModelSelection"]}
      mixed={mixedModel}
      {...setting("project-memory-model")}
      description={gt`Writes Memory.md and builds historical session memory. Follows the text generation model until you choose one here.`}
      resetAction={
        hasServerTargets && (mixedRawModel || settings.projectMemoryModelSelection !== null) ? (
          <SettingResetButton
            ariaLabel={gt`Reset memory model to default`}
            onClick={() => updateSettings({ projectMemoryModelSelection: null })}
          />
        ) : null
      }
      control={
        !hasServerTargets ? (
          <span className="text-sm text-muted-foreground">
            {configPending ? (
              <T>Loading…</T>
            ) : (
              <T>Connect an environment to choose its memory model.</T>
            )}
          </span>
        ) : !entries.some((entry) => entry.enabled && entry.isAvailable) ? (
          <span className="text-sm text-muted-foreground">
            <T>No text generation providers available.</T>
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Memory model`}
              {...(mixedModel ? { triggerLabel: gt`Mixed` } : {})}
              getModelDisabledReason={modelDisabledReason}
              {...(environmentId
                ? {
                    onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                      void navigate({
                        to: "/settings/providers",
                        search: { environmentId, instanceId },
                      });
                    },
                  }
                : {})}
              onInstanceModelChange={(instanceId, model) => {
                const reason = modelDisabledReason(instanceId, model);
                if (reason) {
                  toastManager.add({
                    type: "error",
                    title: gt`Memory model not saved`,
                    description: reason,
                  });
                  return;
                }
                updateSettings({
                  projectMemoryModelSelection: pickModelSelection(
                    mixedModel ? null : selection,
                    instanceId,
                    model,
                  ),
                });
              }}
            />
            {instanceEntry && !mixedModel ? (
              <TraitsPicker
                provider={instanceEntry.driverKind}
                models={instanceEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                includePlanAgent={selectsPlanAgent(selection.options)}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    projectMemoryModelSelection: createModelSelection(
                      selection.instanceId,
                      selection.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        )
      }
    />
  );
}

const buildPermissionsAtom = environmentAtomList(
  "web-project-memory-build-permissions",
  projectEnvironment.buildMemory.permissionAtom,
);

/** An environment builds each of its projects that has memory on, so one override is enough there. */
const hasMemoryToBuild = ({ projectId, settings }: ScopedSettingsTarget) =>
  settings.projectMemoryEnabled ||
  (projectId === null &&
    Object.values(settings.projectSettingsOverrides).some(
      (override) => override.projectMemoryEnabled === true,
    ));

interface BuildTotals {
  readonly entries: number;
  readonly skipped: number;
  readonly failed: number;
  readonly projects: number;
}

function ProjectMemoryBuildRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { scope, connectedEnvironments, targets } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const buildMemory = useAtomCommand(projectEnvironment.buildMemory);
  const [building, setBuilding] = useState(false);
  const [totals, setTotals] = useState<BuildTotals | null>(null);
  const supportedTargets = targets.filter(
    (target) =>
      hasMemoryToBuild(target) &&
      connectedEnvironments.find(
        (environment) => environment.environmentId === target.environmentId,
      )?.serverConfig?.environment.capabilities.projectMemory === true,
  );
  const permissions = useAtomValue(
    buildPermissionsAtom(
      environmentIdsKey(supportedTargets.map(({ environmentId }) => environmentId)),
    ),
  );
  const buildTargets = supportedTargets.filter((_, index) => permissions[index]);
  const pendingScopedWrites = useAtomValue(pendingScopedWritesAtom);
  const hasPendingMemoryWrite = pendingScopedWrites.some(
    ({ environmentId, patch, settledOver }) =>
      settledOver === undefined &&
      (patch.projectMemoryEnabled !== undefined ||
        patch.projectMemoryModelSelection !== undefined ||
        patch.textGenerationModelSelection !== undefined ||
        patch.projectSettingsOverrides !== undefined) &&
      buildTargets.some((target) => target.environmentId === environmentId),
  );
  const blockedReason =
    supportedTargets.length === 0
      ? gt`Update the server to build historical session memory.`
      : buildTargets.length === 0
        ? gt`This connection lacks permission to build session memory.`
        : hasPendingMemoryWrite
          ? gt`Saving…`
          : null;

  const summarize = ({ entries, skipped, failed, projects }: BuildTotals) =>
    entries === 0 && failed === 0
      ? gt`All historical threads are already up to date.`
      : failed === 0
        ? gt`Updated ${plural(
            { entries },
            { one: part`${{ entries }} entry`, other: part`${{ entries }} entries` },
          )}, skipped ${{ skipped }} across ${plural(
            { projects },
            { one: part`${{ projects }} project`, other: part`${{ projects }} projects` },
          )}.`
        : gt`Updated ${plural(
            { entries },
            { one: part`${{ entries }} entry`, other: part`${{ entries }} entries` },
          )}, skipped ${{ skipped }}, ${{ failed }} failed across ${plural(
            { projects },
            { one: part`${{ projects }} project`, other: part`${{ projects }} projects` },
          )}.`;

  const build = async () => {
    setBuilding(true);
    setTotals(null);
    const results = await Promise.all(
      buildTargets.map(async ({ environmentId, projectId, label }) => {
        const result = await buildMemory({
          environmentId,
          input: projectId === null ? {} : { projectId },
        });
        if (result._tag === "Success") return [result.value];
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: gt`Could not build session memory on ${{ label }}`,
            description: atomCommandFailureMessage(result, await getMessages()),
          });
        }
        return [];
      }),
    ).finally(() => setBuilding(false));
    const built = results.flat();
    if (built.length === 0) return;
    const next = built.reduce<BuildTotals>(
      (sum, result) => ({
        entries: sum.entries + result.totalUpdatedEntries,
        skipped: sum.skipped + result.totalSkippedThreads,
        failed: sum.failed + result.totalFailedThreads,
        projects: sum.projects + result.projects.length,
      }),
      { entries: 0, skipped: 0, failed: 0, projects: 0 },
    );
    setTotals(next);
    toastManager.add({
      type: next.failed > 0 ? "warning" : "success",
      title: next.failed > 0 ? gt`Session memory partly built` : gt`Session memory built`,
      description: summarize(next),
    });
  };

  return (
    <SettingsRow
      {...setting("project-memory-build")}
      description={
        isProjectScope
          ? gt`Uses the model above to add this project's past threads to its Memory.md.`
          : gt`Adds past threads to Memory.md for each project with memory enabled.`
      }
      status={blockedReason ?? (totals === null ? null : summarize(totals))}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={building || blockedReason !== null}
          onClick={() => void build()}
        >
          {building ? <Spinner aria-hidden /> : null}
          {building ? gt`Building…` : gt`Build historical session memory`}
        </Button>
      }
    />
  );
}
