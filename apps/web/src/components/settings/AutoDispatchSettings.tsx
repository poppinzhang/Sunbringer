import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  AUTO_DISPATCH_GROUPS,
  type AutoDispatchGroup,
  MAX_AUTO_DISPATCH_GROUP_AGENTS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import {
  ComposerEffortColumn,
  describeComposerEffort,
  ModelPickerSpeedFooter,
} from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { AutoDispatchMinRemainingRow } from "./AutoDispatchMinRemainingRow";
import { ReorderButtons } from "./ReorderButtons";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsGroup } from "./SettingsGroup";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type TaskGroup = Exclude<AutoDispatchGroup, "orchestrator">;

const TASK_GROUPS = AUTO_DISPATCH_GROUPS.filter(
  (group): group is TaskGroup => group !== "orchestrator",
);

const TASK_GROUP_COPY: Readonly<Record<TaskGroup, { title: string | Msg; description: string }>> = {
  coding: {
    title: msg({ context: "auto dispatch model group" })`Coding`,
    description: msg("Writes, edits, and debugs code."),
  },
  uiDesign: {
    title: msg({ context: "auto dispatch model group" })`UI design`,
    description: msg("Designs interfaces, layouts, and visual styles."),
  },
  writing: {
    title: msg({ context: "auto dispatch model group" })`Writing`,
    description: msg("Writes docs, reports, and other text."),
  },
  imageProcessing: {
    title: msg({ context: "auto dispatch model group" })`Image processing`,
    description: msg("Creates, edits, and analyzes images."),
  },
  modeling: {
    title: msg({ context: "auto dispatch model group" })`Modeling`,
    description: msg("Builds 3D, data, and system models."),
  },
  supervision: {
    title: msg({ context: "auto dispatch model group" })`Supervision`,
    description: msg("Reviews the work of other agents and checks the results."),
  },
  costOptimization: {
    title: msg({ context: "auto dispatch model group" })`Cost optimization`,
    description: msg("Takes simple tasks to keep costs down."),
  },
  other: {
    title: msg({ context: "auto dispatch model group" })`Other tasks`,
    description: msg("Takes tasks that fit no other group."),
  },
};

// The add picker lists models to add, so none of them shows as the current pick.
const NO_SELECTED_MODELS: ReadonlyArray<ModelSelection> = [];

interface AutoDispatchEditor {
  readonly settings: UnifiedSettings;
  readonly environmentId: EnvironmentId | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly addInstanceId: ProviderInstanceId | null;
  readonly isMixed: (group: AutoDispatchGroup) => boolean;
  readonly modelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly openProviderSetup: ((instanceId: ProviderInstanceId) => void) | null;
  readonly save: (group: AutoDispatchGroup, agents: ReadonlyArray<ModelSelection>) => void;
}

export function AutoDispatchSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { environment, target, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const modelDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );
  const environmentId = environment?.environmentId ?? null;
  const isMixed = (group: AutoDispatchGroup) => {
    const first = targets[0];
    return (
      first !== undefined &&
      targets.some(
        (candidate) =>
          !Equal.equals(candidate.settings.autoDispatch[group], first.settings.autoDispatch[group]),
      )
    );
  };
  const editor: AutoDispatchEditor = {
    settings,
    environmentId,
    providers,
    entries,
    addInstanceId: entries.find((entry) => entry.enabled && entry.isAvailable)?.instanceId ?? null,
    isMixed,
    modelDisabledReason,
    openProviderSetup: environmentId
      ? (instanceId) => {
          void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
        }
      : null,
    save: (group, agents) => {
      // Targets that differ must all receive the edit, even when it matches the shown value.
      if (!isMixed(group) && Equal.equals(agents, settings.autoDispatch[group])) return;
      const autoDispatch: Partial<Record<AutoDispatchGroup, ReadonlyArray<ModelSelection>>> = {
        [group]: agents,
      };
      updateSettings({ autoDispatch });
    },
  };
  const enabledMixed = useScopedSettingsMixed(["autoDispatchEnabled"]);
  // Groups keep their agents while dispatch is off; they unlock once it is on for every target.
  const locked = !settings.autoDispatchEnabled || enabledMixed;
  const lock = {
    inert: locked,
    "aria-disabled": locked || undefined,
    className: locked ? "opacity-50 select-none" : undefined,
  };
  const enabledSetting = setting("auto-dispatch-enabled");
  const groups = setting("auto-dispatch-groups");
  const allowCredits = setting("auto-dispatch-allow-credits");

  return (
    <SettingsPageContainer>
      <SettingsGroup>
        <SettingsRow
          serverScoped
          settingKeys={["autoDispatchEnabled"]}
          mixed={enabledMixed}
          {...enabledSetting}
          description={gt`Assigns tasks to the model groups below automatically. The groups can be edited only while this is on.`}
          control={
            <ScopedSwitch
              settingKeys={["autoDispatchEnabled"]}
              checked={settings.autoDispatchEnabled}
              onCheckedChange={(checked) =>
                updateSettings({ autoDispatchEnabled: Boolean(checked) })
              }
              aria-label={enabledSetting.title}
            />
          }
        />
      </SettingsGroup>
      <SettingsSection title={gt`Orchestration`} {...lock}>
        <AutoDispatchGroupRow
          editor={editor}
          group="orchestrator"
          {...setting("auto-dispatch-orchestrator")}
          description={gt`Plans each request and assigns its tasks to the model groups below.`}
        />
      </SettingsSection>
      <SettingsSection id={groups.id} title={groups.title} {...lock}>
        <AutoDispatchMinRemainingRow />
        <SettingsRow
          serverScoped
          settingKeys={["autoDispatchAllowCredits"]}
          {...allowCredits}
          description={gt`New tasks can use a model that is below Minimum usage left, or out of usage, while its account has paid credits. Work past the plan limit spends them.`}
          control={
            <ScopedSwitch
              settingKeys={["autoDispatchAllowCredits"]}
              checked={settings.autoDispatchAllowCredits}
              onCheckedChange={(checked) =>
                updateSettings({ autoDispatchAllowCredits: Boolean(checked) })
              }
              aria-label={allowCredits.title}
            />
          }
        />
        {TASK_GROUPS.map((group) => (
          <AutoDispatchGroupRow
            key={group}
            editor={editor}
            group={group}
            id={`auto-dispatch-${group}`}
            title={m(TASK_GROUP_COPY[group].title)}
            description={m(TASK_GROUP_COPY[group].description)}
          />
        ))}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function AutoDispatchGroupRow({
  editor,
  group,
  id,
  title,
  description,
}: {
  editor: AutoDispatchEditor;
  group: AutoDispatchGroup;
  id: string;
  title: string;
  description: string;
}) {
  const gt = useGT();
  const agents = editor.settings.autoDispatch[group];
  const mixed = editor.isMixed(group);
  const full = agents.length >= MAX_AUTO_DISPATCH_GROUP_AGENTS;
  const save = (next: ReadonlyArray<ModelSelection>) => editor.save(group, next);
  // A group holds each model once, so a picker refuses the models its other rows hold.
  const disabledReasonExcept =
    (index: number | null) => (instanceId: ProviderInstanceId, model: string) =>
      agents.some(
        (agent, position) =>
          position !== index && agent.instanceId === instanceId && agent.model === model,
      )
        ? gt`Already in this group`
        : editor.modelDisabledReason(instanceId, model);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["autoDispatch"]}
      mixed={mixed}
      id={id}
      title={title}
      description={description}
      status={
        mixed ? gt`Selected environments differ. Editing replaces this group on all of them.` : null
      }
      resetAction={
        agents.length > 0 || mixed ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ title }} to default`}
            onClick={() => save([])}
          />
        ) : null
      }
    >
      <div className="flex flex-col gap-1.5 pt-3 pb-2">
        {agents.map((agent, index) => (
          <AutoDispatchAgentRow
            // oxlint-disable-next-line react/no-array-index-key -- a model change edits the row in place, so its open picker stays mounted
            key={index}
            editor={editor}
            agent={agent}
            label={gt`${{ group: title }} agent ${{ number: index + 1 }}`}
            removeLabel={gt`Remove ${{ group: title }} agent ${{ number: index + 1 }}`}
            getModelDisabledReason={disabledReasonExcept(index)}
            onChange={(next) =>
              save(agents.map((candidate, position) => (position === index ? next : candidate)))
            }
            onRemove={() => save(agents.filter((_, position) => position !== index))}
            reorder={
              agents.length > 1
                ? {
                    canMoveUp: index > 0,
                    canMoveDown: index < agents.length - 1,
                    onMove: (direction) => {
                      const next = [...agents];
                      const [moved] = next.splice(index, 1);
                      if (moved) next.splice(index + direction, 0, moved);
                      save(next);
                    },
                  }
                : null
            }
          />
        ))}
        {editor.addInstanceId ? (
          <div className="flex min-h-7 flex-wrap items-center gap-2">
            <ProviderModelPicker
              environmentId={editor.environmentId}
              activeInstanceId={editor.addInstanceId}
              model=""
              selectedModels={NO_SELECTED_MODELS}
              lockedProvider={null}
              instanceEntries={editor.entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                editor.settings,
                editor.providers,
              )}
              disabled={full}
              triggerLabel={gt`Add agent`}
              triggerIcon={<PlusIcon className="size-3.5" />}
              triggerAriaLabel={gt`Add agent to ${{ group: title }}`}
              triggerClassName="px-2 text-xs font-medium text-muted-foreground sm:text-xs"
              getModelDisabledReason={disabledReasonExcept(null)}
              {...(editor.openProviderSetup
                ? { onOpenProviderSetup: editor.openProviderSetup }
                : {})}
              onInstanceModelChange={(instanceId, model) =>
                save([...agents, createModelSelection(instanceId, model)])
              }
            />
            {full ? (
              <span className="text-xs text-muted-foreground">
                <T>
                  Up to <Var>{MAX_AUTO_DISPATCH_GROUP_AGENTS}</Var> agents
                </T>
              </span>
            ) : null}
          </div>
        ) : agents.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No providers available</T>
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function AutoDispatchAgentRow({
  editor,
  agent,
  label,
  removeLabel,
  getModelDisabledReason,
  onChange,
  onRemove,
  reorder,
}: {
  editor: AutoDispatchEditor;
  agent: ModelSelection;
  label: string;
  removeLabel: string;
  getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  onChange: (next: ModelSelection) => void;
  onRemove: () => void;
  /** Null while the group holds one agent, which has nowhere to move. */
  reorder: {
    canMoveUp: boolean;
    canMoveDown: boolean;
    onMove: (direction: -1 | 1) => void;
  } | null;
}) {
  const m = useMessages();
  const instanceEntry = editor.entries.find((entry) => entry.instanceId === agent.instanceId);
  const traits: TraitsSelectionInput | null =
    instanceEntry && editor.modelDisabledReason(agent.instanceId, agent.model) === null
      ? {
          provider: instanceEntry.driverKind,
          instanceId: agent.instanceId,
          models: instanceEntry.models,
          model: agent.model,
          modelOptions: agent.options ?? [],
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) =>
            onChange(createModelSelection(agent.instanceId, agent.model, options)),
        }
      : null;
  // Effort follows the model name inside the trigger, and its levels dock beside the model list.
  const effort = describeComposerEffort(traits, editor.settings.effortDisplay, "sm", m);

  return (
    <div role="group" aria-label={label} className="flex items-center gap-2">
      <ProviderModelPicker
        environmentId={editor.environmentId}
        activeInstanceId={agent.instanceId}
        model={agent.model}
        lockedProvider={null}
        instanceEntries={editor.entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          editor.settings,
          editor.providers,
          agent.instanceId,
          agent.model,
        )}
        triggerClassName={cn(
          SETTINGS_PICKER_TRIGGER_CLASSNAME,
          "group/model-trigger data-popup-open:bg-accent/50",
        )}
        triggerSuffix={effort.suffix}
        triggerDetail={effort.detail}
        effortColumn={<ComposerEffortColumn traits={traits} />}
        footer={traits ? <ModelPickerSpeedFooter traits={traits} /> : null}
        dockedBelow
        getModelDisabledReason={getModelDisabledReason}
        {...(editor.openProviderSetup ? { onOpenProviderSetup: editor.openProviderSetup } : {})}
        onInstanceModelChange={(instanceId, model) =>
          onChange(pickModelSelection(agent, instanceId, model))
        }
      />
      <span className="ms-auto flex shrink-0 items-center gap-0.5">
        {reorder ? <ReorderButtons name={label} {...reorder} /> : null}
        <Button variant="ghost-muted" size="icon-sm" aria-label={removeLabel} onClick={onRemove}>
          <XIcon />
        </Button>
      </span>
    </div>
  );
}
