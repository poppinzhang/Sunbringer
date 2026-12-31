import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  AUTO_DISPATCH_TASK_GROUP_COPY,
  moveAutoDispatchAgent,
} from "@t3tools/client-runtime/auto-dispatch";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  AUTO_DISPATCH_TASK_GROUPS,
  type AutoDispatchGroup,
  MAX_AUTO_DISPATCH_GROUP_AGENTS,
  MAX_AUTO_DISPATCH_MIN_REMAINING_PERCENT,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { SliderRow } from "../../components/ui/SliderRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import { describeAutoDispatchAgent } from "./autoDispatchSettings.logic";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { uniformMobileSetting, type ScopedMobileSettingsTarget } from "./settings-scoped-server";

const MIN_REMAINING_STEP = 5;

/** Agent picker saves still in flight; the page locks its groups so an edit can't undo them. */
export const autoDispatchAgentSavesAtom = Atom.make(0).pipe(Atom.keepAlive);

interface AutoDispatchSettingsSectionsProps {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly pending: boolean;
  readonly disabledFor: (key: string) => boolean;
  readonly managedSubtitle: (key: string, subtitle: string) => string;
  readonly write: (patch: ServerSettingsPatch) => void;
}

export function AutoDispatchSettingsSections(props: AutoDispatchSettingsSectionsProps) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabledFor, managedSubtitle, write } = props;
  const savingAgents = useAtomValue(autoDispatchAgentSavesAtom) > 0;
  // Groups keep their agents while dispatch is off; they unlock once it is on for every target.
  const locked = savingAgents || uniformMobileSetting(targets, "autoDispatchEnabled") !== true;
  const groupProps = {
    targets,
    disabled: locked || disabledFor("autoDispatch"),
    managedSubtitle,
    write,
  };

  return (
    <>
      <SettingsSection>
        <SettingsSwitchRow
          icon="point.3.connected.trianglepath.dotted"
          label={gt`Auto dispatch`}
          subtitle={managedSubtitle(
            "autoDispatchEnabled",
            gt`Assigns tasks to the model groups below automatically. The groups can be edited only while this is on.`,
          )}
          value={uniformMobileSetting(targets, "autoDispatchEnabled")}
          disabled={savingAgents || disabledFor("autoDispatchEnabled")}
          onValueChange={(value) => write({ autoDispatchEnabled: value })}
        />
      </SettingsSection>
      <AutoDispatchGroupSection
        {...groupProps}
        group="orchestrator"
        title={gt`Orchestrator model`}
        description={gt`Plans each request and assigns its tasks to the model groups below.`}
      />
      <SettingsSection
        title={gt`Model groups`}
        separated
        footer={managedSubtitle(
          "autoDispatchMinRemainingPercent",
          gt`New tasks skip a model that has less than this much of its usage limit left and go to the next model in the group. At 0%, a model is skipped only after its limit runs out.`,
        )}
      >
        <MinRemainingRow
          targets={targets}
          pending={props.pending}
          disabled={locked || disabledFor("autoDispatchMinRemainingPercent")}
          write={write}
        />
        <SettingsSwitchRow
          icon="creditcard"
          label={gt`Allow spending credits`}
          subtitle={managedSubtitle(
            "autoDispatchAllowCredits",
            gt`New tasks can use a model that is below Minimum usage left, or out of usage, while its account has paid credits. Work past the plan limit spends them.`,
          )}
          value={uniformMobileSetting(targets, "autoDispatchAllowCredits")}
          disabled={locked || disabledFor("autoDispatchAllowCredits")}
          onValueChange={(value) => write({ autoDispatchAllowCredits: value })}
        />
      </SettingsSection>
      {AUTO_DISPATCH_TASK_GROUPS.map((group) => (
        <AutoDispatchGroupSection
          key={group}
          {...groupProps}
          group={group}
          title={m(AUTO_DISPATCH_TASK_GROUP_COPY[group].title)}
          description={m(AUTO_DISPATCH_TASK_GROUP_COPY[group].description)}
        />
      ))}
    </>
  );
}

function MinRemainingRow(
  props: Pick<AutoDispatchSettingsSectionsProps, "targets" | "pending" | "write"> & {
    readonly disabled: boolean;
  },
) {
  const gt = useGT();
  const locale = useLocale();
  const saved = uniformMobileSetting(props.targets, "autoDispatchMinRemainingPercent");
  // Holds the thumb where the drag left it while the page still shows the settings before the save.
  const [picked, setPicked] = useState<number | null>(null);
  if (!props.pending && picked !== null) setPicked(null);
  const shown = picked ?? saved;
  return (
    <SliderRow
      icon="chart.bar.xaxis"
      label={gt`Minimum usage left`}
      valueLabel={
        shown === null
          ? gt({ context: "values differ across targets" })`Mixed`
          : (shown / 100).toLocaleString(locale, { style: "percent" })
      }
      min={0}
      max={MAX_AUTO_DISPATCH_MIN_REMAINING_PERCENT}
      step={MIN_REMAINING_STEP}
      value={shown ?? props.targets[0]?.settings.autoDispatchMinRemainingPercent ?? 0}
      disabled={props.disabled}
      onChange={(value) => {
        setPicked(value);
        props.write({ autoDispatchMinRemainingPercent: value });
      }}
    />
  );
}

function AutoDispatchGroupSection(
  props: Pick<AutoDispatchSettingsSectionsProps, "targets" | "managedSubtitle" | "write"> & {
    readonly group: AutoDispatchGroup;
    readonly title: string;
    readonly description: string;
    readonly disabled: boolean;
  },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const { targets, group, title, disabled } = props;
  const target = targets[0];
  const config = useEnvironmentServerConfig(target?.environment.environmentId ?? null);
  if (!target) return null;
  const agents = target.settings.autoDispatch[group];
  const mixed = targets.some(
    (candidate) => !Equal.equals(candidate.settings.autoDispatch[group], agents),
  );
  const full = agents.length >= MAX_AUTO_DISPATCH_GROUP_AGENTS;
  const save = (next: ReadonlyArray<ModelSelection>) =>
    props.write({ autoDispatch: { [group]: next } });
  const differs = gt`Selected environments differ. Editing replaces this group on all of them.`;
  const openPicker = (index: number | null) =>
    navigation.navigate("SettingsAutoDispatchAgent", { group, index });

  return (
    <SettingsSection
      title={title}
      separated
      footer={props.managedSubtitle(
        "autoDispatch",
        mixed ? `${props.description} ${differs}` : props.description,
      )}
    >
      {agents.map((agent, index) => (
        <AutoDispatchAgentRow
          key={`${agent.instanceId}:${agent.model}`}
          config={config}
          projectId={target.projectId}
          agent={agent}
          label={gt`${{ group: title }} agent ${{ number: index + 1 }}`}
          disabled={disabled}
          canMoveUp={index > 0}
          canMoveDown={index < agents.length - 1}
          onOpen={() => openPicker(index)}
          onMove={(direction) => save(moveAutoDispatchAgent(agents, index, direction))}
          onRemove={() => save(agents.filter((_, position) => position !== index))}
        />
      ))}
      <ListActionRow
        icon="plus"
        label={gt`Add agent`}
        {...(full
          ? { description: gt`Up to ${{ count: MAX_AUTO_DISPATCH_GROUP_AGENTS }} agents` }
          : {})}
        disabled={disabled || full}
        onPress={() => openPicker(null)}
      />
      {mixed ? (
        <ListActionRow
          icon="arrow.uturn.backward"
          label={gt`Reset ${{ title }} to default`}
          disabled={disabled}
          onPress={() => save([])}
        />
      ) : null}
    </SettingsSection>
  );
}

function AutoDispatchAgentRow(props: {
  readonly config: ReturnType<typeof useEnvironmentServerConfig>;
  readonly projectId: ProjectId | null;
  readonly agent: ModelSelection;
  readonly label: string;
  readonly disabled: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onOpen: () => void;
  readonly onMove: (direction: -1 | 1) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { config, projectId, agent, disabled } = props;
  const { option, name, description } = describeAutoDispatchAgent(config, projectId, agent, m);
  const problem = option?.isUnavailable
    ? gt({ context: "model cannot be used" })`Unavailable`
    : undefined;

  return (
    <View className="flex-row items-center">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[props.label, name, description, problem].filter(Boolean).join(", ")}
        accessibilityState={{ disabled }}
        disabled={disabled}
        className="min-w-0 flex-1 active:opacity-60"
        onPress={props.onOpen}
      >
        <ListRowLayout
          leading={
            <ProviderIcon
              provider={option?.providerDriver}
              iconUrl={option?.providerIconUrl}
              size={22}
            />
          }
          label={name}
          description={description}
          problem={problem}
          disabled={disabled}
        />
      </RowPressable>
      <Menu
        actions={[
          ...(props.canMoveUp || props.canMoveDown
            ? [
                {
                  id: "up",
                  title: gt`Move up`,
                  image: "arrow.up",
                  attributes: { disabled: disabled || !props.canMoveUp },
                },
                {
                  id: "down",
                  title: gt`Move down`,
                  image: "arrow.down",
                  attributes: { disabled: disabled || !props.canMoveDown },
                },
              ]
            : []),
          {
            id: "remove",
            title: gt`Remove`,
            image: "trash",
            attributes: { destructive: true, disabled },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "up") props.onMove(-1);
          else if (nativeEvent.event === "down") props.onMove(1);
          else if (nativeEvent.event === "remove") props.onRemove();
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ title: props.label }}`}
          accessibilityState={{ disabled }}
          disabled={disabled}
          className="size-12 items-center justify-center active:opacity-60 disabled:opacity-45"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}
