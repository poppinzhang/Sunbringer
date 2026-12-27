import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsPatch, TextGeneratorModel } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CatalogPicker } from "./CatalogPicker";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  buildProjectMemoryModelOptions,
  collectProjectMemoryTextGeneratorTargets,
  formatProjectMemoryBuildCounts,
  formatProjectMemoryBuildFailures,
  formatProjectMemoryModelOptionDescription,
  hasMemoryToBuild,
  resolveProjectMemoryBuildState,
  resolveProjectMemoryModelDisplay,
  summarizeProjectMemoryBuildOutcomes,
  type ProjectMemoryBuildSummary,
} from "./projectMemorySettings.logic";
import { uniformMobileSetting, type ScopedMobileSettingsTarget } from "./settings-scoped-server";
import { textGeneratorModels } from "./textGenerators";

// Keyed by sorted environment IDs so atom identity stays stable across target array rebuilds.
const buildableEnvironmentsAtom = Atom.family((key: string) => {
  const ids: readonly EnvironmentId[] = JSON.parse(key);
  return Atom.make(
    (get) => new Set(ids.filter((id) => get(projectEnvironment.buildMemory.permissionAtom(id)))),
  );
});

const providersByEnvironmentAtom = Atom.family((key: string) => {
  const ids: readonly EnvironmentId[] = JSON.parse(key);
  return Atom.make((get) => {
    const byEnvironment = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
    for (const id of ids) {
      const providers = get(serverEnvironment.providersValueAtom(id));
      if (providers !== null) byEnvironment.set(id, providers);
    }
    return byEnvironment;
  });
});

interface ProjectMemorySettingsSectionProps {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly pending: boolean;
  readonly disabledFor: (key: string) => boolean;
  readonly managedSubtitle: (key: string, subtitle: string) => string;
  readonly write: (patch: ServerSettingsPatch) => void;
}

export function ProjectMemorySettingsSection(props: ProjectMemorySettingsSectionProps) {
  const gt = useGT();
  const { targets, disabledFor, managedSubtitle, write } = props;
  const enabledValue = uniformMobileSetting(targets, "projectMemoryEnabled");

  return (
    <SettingsSection title={gt`Cross-session project memory`}>
      <SettingsSwitchRow
        icon="brain"
        label={gt`Cross-session project memory`}
        subtitle={managedSubtitle(
          "projectMemoryEnabled",
          gt`Automatically maintain ${{ file: "Memory.md" }} with task summaries, postmortems, and thread links. New threads get a first-message reminder to check it. Prior historical threads are ignored until built, and existing memory stays readable when turned off.`,
        )}
        value={enabledValue}
        disabled={disabledFor("projectMemoryEnabled")}
        onValueChange={(value) => write({ projectMemoryEnabled: value })}
      />
      {targets.some(hasMemoryToBuild) ? <ProjectMemoryEnabledControls {...props} /> : null}
    </SettingsSection>
  );
}

function ProjectMemoryEnabledControls(props: ProjectMemorySettingsSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const { targets, projectSelected, pending } = props;
  const [buildingRun, setBuildingRun] = useState<{
    readonly runId: number;
    readonly scopeKey: string;
  } | null>(null);
  const runIdRef = useRef(0);
  const scopeKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId ?? "*"}`)
    .join(",");
  const building = buildingRun?.scopeKey === scopeKey;
  const [lastBuild, setLastBuild] = useState<{
    readonly scopeKey: string;
    readonly summary: ProjectMemoryBuildSummary;
  } | null>(null);

  const uniqueEnvironmentIds = [
    ...new Set(targets.map((target) => target.environment.environmentId)),
  ].sort();
  const environmentIdsKey = JSON.stringify(uniqueEnvironmentIds);
  const buildableEnvironments = useAtomValue(buildableEnvironmentsAtom(environmentIdsKey));
  const buildMemory = useAtomCommand(projectEnvironment.buildMemory, {
    label: "project memory build",
    reportFailure: false,
  });

  const buildState = resolveProjectMemoryBuildState(
    targets,
    projectSelected,
    buildableEnvironments,
  );
  const visibleSummary = lastBuild?.scopeKey === scopeKey ? lastBuild.summary : null;
  const singleEnvironment = uniqueEnvironmentIds.length <= 1;
  const buildFailureText =
    visibleSummary === null
      ? null
      : formatProjectMemoryBuildFailures(visibleSummary, singleEnvironment);

  const scopeGuidance =
    buildState.skippedUnsupportedCount > 0
      ? projectSelected
        ? gt`Scan prior threads in this project on environments that support project memory.`
        : gt`Scan prior threads for enabled projects on environments that support project memory.`
      : projectSelected
        ? gt`Scan prior threads in this project and summarize them into ${{ file: "Memory.md" }}.`
        : singleEnvironment
          ? gt`Scan prior threads for enabled projects in this environment and summarize them into ${{ file: "Memory.md" }}.`
          : gt`Scan prior threads for enabled projects in the selected environments and summarize them into ${{ file: "Memory.md" }}.`;

  const buildDescription = building
    ? projectSelected
      ? gt`Scanning historical threads in this project…`
      : gt`Scanning historical threads in enabled projects…`
    : buildState.disabledReason === "unsupported"
      ? singleEnvironment
        ? gt`Update this environment to build historical session memory.`
        : gt`Update the selected environments to build historical session memory.`
      : buildState.disabledReason === "no-permission"
        ? singleEnvironment
          ? gt`You do not have permission to build memory on this environment.`
          : gt`You do not have permission to build memory on the selected environments.`
        : visibleSummary !== null && visibleSummary.succeededCalls > 0
          ? formatProjectMemoryBuildCounts(visibleSummary, m)
          : scopeGuidance;

  const runBuild = async () => {
    if (building || pending || buildState.calls.length === 0) return;
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    const startedScopeKey = scopeKey;
    const calls = buildState.calls;
    setBuildingRun({ runId, scopeKey: startedScopeKey });
    const outcomes = await Promise.all(
      calls.map(async (call) => ({
        environmentLabel: call.environmentLabel,
        result: await buildMemory({
          environmentId: call.environmentId,
          input: call.input,
        }),
      })),
    );
    setBuildingRun((current) => (current?.runId === runId ? null : current));
    if (runIdRef.current !== runId) return;
    const summary = summarizeProjectMemoryBuildOutcomes(outcomes, m);
    if (summary.succeededCalls === 0 && summary.failures.length === 0) return;
    setLastBuild({ scopeKey: startedScopeKey, summary });
    const failures = formatProjectMemoryBuildFailures(summary, singleEnvironment);
    if (failures !== null) {
      const counts = summary.succeededCalls > 0 ? formatProjectMemoryBuildCounts(summary, m) : null;
      Dialog.alert(
        gt`Could not build historical session memory`,
        counts === null ? failures : `${failures}\n\n${counts}`,
      );
      return;
    }
    Dialog.alert(
      summary.failedThreads > 0
        ? gt`Session memory partly built`
        : gt`Historical session memory built`,
      formatProjectMemoryBuildCounts(summary, m),
    );
  };

  return (
    <>
      {targets.some((target) => target.settings.projectMemoryEnabled) ? (
        <ProjectMemoryModelRow {...props} environmentIdsKey={environmentIdsKey} />
      ) : null}
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="arrow.clockwise"
          label={building ? gt`Building…` : gt`Build historical session memory`}
          description={buildDescription}
          {...(buildFailureText === null ? {} : { problem: buildFailureText })}
          loading={building}
          disabled={pending || buildState.calls.length === 0}
          onPress={() => void runBuild()}
        />
      </View>
    </>
  );
}

function ProjectMemoryModelRow(
  props: ProjectMemorySettingsSectionProps & { readonly environmentIdsKey: string },
) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabledFor, managedSubtitle, write, environmentIdsKey } = props;
  const [pickerOpen, setPickerOpen] = useState(false);
  const providersByEnvironment = useAtomValue(providersByEnvironmentAtom(environmentIdsKey));
  const modelDisplay = resolveProjectMemoryModelDisplay(targets, providersByEnvironment, m);
  const modelDisabled = disabledFor("projectMemoryModelSelection");

  return (
    <>
      <View className="border-t border-border-subtle">
        <ListRow
          icon="robot"
          label={gt`Memory model`}
          description={managedSubtitle("projectMemoryModelSelection", modelDisplay.activeLabel)}
          disabled={modelDisabled}
          onPress={() => setPickerOpen(true)}
        />
      </View>
      {pickerOpen ? (
        <ProjectMemoryModelPickerSheet
          targets={targets}
          providersByEnvironment={providersByEnvironment}
          disabled={modelDisabled}
          onSelect={(selection) => write({ projectMemoryModelSelection: selection })}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
    </>
  );
}

function ProjectMemoryModelPickerSheet(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>;
  readonly disabled: boolean;
  readonly onSelect: (selection: ModelSelection | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { targets, providersByEnvironment, disabled, onSelect, onClose } = props;
  const targetEnvironments = targets.map((target) => target.environment);
  const writableEnvironments = useEnvironmentsWithScope(targetEnvironments, AuthSettingsWriteScope);
  const generatorTargets = collectProjectMemoryTextGeneratorTargets(targets, writableEnvironments);
  const generatorResults = useAtomValue(
    textGeneratorModels.catalogAtom(JSON.stringify(generatorTargets.map((entry) => entry.key))),
  );

  const generatorCatalogByKey = new Map<string, ReadonlyArray<TextGeneratorModel>>();
  let loadingGenerators = false;
  for (const [index, entry] of generatorTargets.entries()) {
    const result = generatorResults[index];
    const models = result && AsyncResult.getOrElse(result, () => null);
    if (models !== null && models !== undefined) {
      generatorCatalogByKey.set(entry.key, models);
    } else if (result?._tag !== "Failure") {
      loadingGenerators = true;
    }
  }

  const display = resolveProjectMemoryModelDisplay(
    targets,
    providersByEnvironment,
    m,
    generatorCatalogByKey,
  );
  const options = buildProjectMemoryModelOptions(
    targets,
    providersByEnvironment,
    generatorCatalogByKey,
    m,
  );

  const choose = (selection: ModelSelection | null) => {
    if (disabled) return;
    onSelect(selection);
    onClose();
  };

  return (
    <Sheet title={gt`Memory model`} onClose={onClose}>
      <SheetFormScrollView>
        <ListSection>
          <ListChoiceRow
            label={gt`Text generation model (default)`}
            description={display.defaultOptionDescription}
            selected={display.defaultSelected}
            disabled={disabled}
            onPress={() => choose(null)}
          />
        </ListSection>
        <CatalogPicker
          items={options}
          value={display.pickerValue}
          disabled={disabled}
          isItemDisabled={(option) => option.unavailable}
          onChange={(option) => {
            if (option.unavailable) return;
            choose(createModelSelection(option.instanceId, option.model));
          }}
          title={gt`Models`}
          footer={loadingGenerators ? gt`Loading models from enabled text generators…` : undefined}
          searchLabel={gt`Search memory models`}
          placeholder={gt`Search models`}
          empty={
            options.length === 0 ? (
              <T>No text-generation models are available.</T>
            ) : (
              <T>No matching models.</T>
            )
          }
          showAllLabel={(count) =>
            gt`${plural({ count }, { one: part`Show all ${{ count }} model`, other: part`Show all ${{ count }} models` })}`
          }
          describe={formatProjectMemoryModelOptionDescription}
        />
      </SheetFormScrollView>
    </Sheet>
  );
}
