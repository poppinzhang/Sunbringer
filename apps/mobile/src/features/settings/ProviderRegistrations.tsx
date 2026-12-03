import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  isManagedDriverAllowed,
  isManagedSettingPath,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { IconButton } from "../../components/ui/IconButton";
import { orderedProviderRegistrations } from "@t3tools/shared/serverSettings";
import { moveItemByOne } from "@t3tools/shared/Array";
import { useEnvironmentScope } from "../../state/session";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProviderInstanceMutation } from "./useProviderInstanceMutation";
import type { SettingsTarget } from "./settings-environment-filter";

export function ProviderRegistrations({
  environment,
  providers,
  renderAccount,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly renderAccount: (provider: ServerProvider) => ReactNode;
}) {
  const gt = useGT();
  const [selectedId, setSelectedId] = useState<ProviderInstanceId | null>(null);
  const { run, saveOrder, pending, error } = useProviderInstanceMutation(environment);
  const { settings, managedPolicy } = environment.serverConfig;
  const entries = orderedProviderRegistrations(settings, providers);
  const canWriteSettings = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environment.environmentId),
  );
  const canMove =
    canWriteSettings &&
    canUpdate &&
    !pending &&
    !isManagedSettingPath(managedPolicy, "providerInstanceOrder");
  function move(index: number, direction: -1 | 1) {
    const ids = entries.map((entry) => entry.instanceId);
    const next = moveItemByOne(ids, index, direction);
    if (canMove && next !== ids) void saveOrder(next);
  }
  const selected = selectedId ? settings.providerInstances[selectedId] : undefined;
  const snapshots = new Map(providers.map((provider) => [provider.instanceId, provider]));
  const selectedProvider = selectedId ? snapshots.get(selectedId) : undefined;
  if (selectedId && !selected) setSelectedId(null);
  const availableDrivers = providerClients.definitions.filter(
    (option) =>
      option.driverKind !== "acpRegistry" &&
      isManagedDriverAllowed(managedPolicy, option.driverKind),
  );
  function add(driverId: string) {
    const option = availableDrivers.find((item) => item.driverKind === driverId);
    if (!option || pending) return;
    const driver = option.driverKind;
    const ids = new Set(Object.keys(settings.providerInstances));
    const makeId = (name: string) =>
      deriveAvailableInstanceId(
        (label) => (label === option.label ? driver : deriveInstanceId(driver, label) || driver),
        name,
        ids,
      );
    const suggestedId = makeId(option.label);
    const suggestedName =
      suggestedId === driver
        ? option.label
        : `${option.label} ${suggestedId.slice(driver.length + 1)}`;
    Dialog.prompt({
      title: gt("Add provider"),
      placeholder: gt("Name"),
      initialValue: suggestedName,
      confirmText: gt("Add"),
      onConfirm: (value) => {
        const displayName = value.trim() || suggestedName;
        const instanceId = ProviderInstanceId.make(
          displayName === suggestedName ? suggestedId : makeId(displayName),
        );
        void run({
          operation: "create",
          instanceId,
          instance: {
            driver,
            enabled: true,
            displayName,
            ...(driver === "codex" ? { config: { setupMode: "existing" } } : {}),
          },
        });
      },
    });
  }
  return (
    <>
      {entries.map(({ instanceId, instance }, index) => {
        const provider = snapshots.get(instanceId);
        const name =
          instance.displayName ??
          provider?.displayName ??
          providerClients.get(instance.driver)?.label ??
          instanceId;
        return (
          <View key={instanceId} className="flex-row items-center pe-2">
            <NavigationRow
              className="min-w-0 flex-1"
              title={name}
              subtitle={
                !resolveProviderInstanceEnabled(instance) ? gt("Turned off") : provider?.message
              }
              leading={
                <ProviderIcon provider={instance.driver} iconUrl={provider?.iconUrl} size={20} />
              }
              onPress={() => setSelectedId(instanceId)}
            />
            <IconButton
              icon="arrow.up"
              accessibilityLabel={gt("Move {name} up", { name })}
              disabled={!canMove || index === 0}
              onPress={() => move(index, -1)}
            />
            <IconButton
              icon="arrow.down"
              accessibilityLabel={gt("Move {name} down", { name })}
              disabled={!canMove || index === entries.length - 1}
              onPress={() => move(index, 1)}
            />
          </View>
        );
      })}
      {entries.length === 0 ? (
        <AppText className="p-4 text-foreground-muted">{gt("No providers configured.")}</AppText>
      ) : null}
      {availableDrivers.length > 0 ? (
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt("Add provider")}
          actions={availableDrivers.map((option) => ({
            id: option.driverKind,
            title: option.label,
            attributes: { disabled: pending },
          }))}
          onPressAction={({ nativeEvent }) => add(nativeEvent.event)}
        >
          <ListRowLayout icon="plus" label={gt("Add provider")} disabled={pending} />
        </Menu>
      ) : null}
      {error ? (
        <AppText accessibilityRole="alert" className="p-4 text-danger-foreground">
          {error}
        </AppText>
      ) : null}
      {selectedId && selected ? (
        <ProviderDetail
          key={selectedId}
          environment={environment}
          instanceId={selectedId}
          instance={selected}
          onClose={() => setSelectedId(null)}
        >
          {selectedProvider ? renderAccount(selectedProvider) : null}
        </ProviderDetail>
      ) : null}
    </>
  );
}

function ProviderDetail({
  environment,
  instanceId,
  instance,
  onClose,
  children,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = environment;
  const checkActivity = useAtomCommand(serverEnvironment.getProviderInstanceActivity, {
    reportFailure: false,
  });
  const canCheckActivity = useAtomValue(
    serverEnvironment.getProviderInstanceActivity.permissionAtom(environmentId),
  );
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const [checking, setChecking] = useState(false);
  const [hasActiveTasks, setHasActiveTasks] = useState<boolean | null>(null);
  const name =
    instance.displayName ?? providerClients.get(instance.driver)?.label ?? String(instanceId);
  const policy = environment.serverConfig.managedPolicy;
  const locked = isManagedSettingPath(policy, `providerInstances.${instanceId}`);
  async function readActivity() {
    setChecking(true);
    setError(null);
    const result = await checkActivity({ environmentId, input: { instanceId } });
    setChecking(false);
    if (result._tag === "Success") {
      return result.value.hasActiveTasks;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(failure, messages) ?? gt("Could not check for running tasks."));
    }
    return null;
  }
  async function deleteProvider() {
    if (locked || checking || pending || !canCheckActivity) return;
    if (!hasActiveTasks) {
      const active = await readActivity();
      if (active === null) return;
      if (hasActiveTasks === null || active) {
        setHasActiveTasks(active);
        return;
      }
    }
    if (await run({ operation: "remove", instanceId })) onClose();
  }
  return (
    <Sheet
      title={
        hasActiveTasks === null
          ? name
          : gt("Delete {provider} from Sunbringer?", { provider: name })
      }
      onClose={onClose}
      dismissDisabled={pending || checking}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-3 pb-8"
      >
        {hasActiveTasks === null ? (
          <ListSection>
            {children}
            <ListToggleRow
              label={gt("Enabled")}
              disabled={
                pending || checking || locked || !isManagedDriverAllowed(policy, instance.driver)
              }
              value={resolveProviderInstanceEnabled(instance)}
              onValueChange={(enabled) => {
                void run({
                  operation: "upsert",
                  instanceId,
                  instance: {
                    ...instance,
                    enabled,
                    ...(providerInstanceConfigEnabledFlag(instance.config) !== undefined
                      ? { config: { ...(instance.config as Record<string, unknown>), enabled } }
                      : {}),
                  },
                });
              }}
            />
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt("Delete Provider")}
              disabled={pending || locked || !canCheckActivity}
              loading={checking}
              onPress={() => void deleteProvider()}
            />
          </ListSection>
        ) : (
          <>
            <AppText className="text-foreground">
              {gt(
                "This removes the provider configuration from this server. Your installed agent and chat history are kept.",
              )}
            </AppText>
            {hasActiveTasks ? (
              <AppText accessibilityRole="alert" className="text-danger-foreground">
                {gt("This provider has running tasks. Deleting the provider will stop them.")}
              </AppText>
            ) : null}
            <View className="flex-row flex-wrap justify-end gap-2">
              <Button
                label={gt("Cancel")}
                disabled={pending || checking}
                onPress={() => {
                  setError(null);
                  setHasActiveTasks(null);
                }}
              />
              <Button
                tone="danger"
                label={gt("Delete Provider")}
                loading={pending || checking}
                onPress={() => void deleteProvider()}
              />
            </View>
          </>
        )}
        {error ? (
          <AppText accessibilityRole="alert" className="text-danger-foreground">
            {error}
          </AppText>
        ) : null}
      </ScreenScrollView>
    </Sheet>
  );
}
