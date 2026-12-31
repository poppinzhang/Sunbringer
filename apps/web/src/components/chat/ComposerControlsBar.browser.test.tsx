import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { type ComponentProps, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { createStore } from "zustand";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ComposerControlsBar } from "./ComposerControlsBar";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [
            { id: "low", label: "Low", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    },
  },
];
const entries = deriveProviderInstanceEntries([
  {
    instanceId,
    driver,
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  },
]);
const agent: ModelSelection = {
  instanceId,
  model: "gemini-4-neon",
  options: [{ id: "effort", value: "high" }],
};
const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("restored-auto-dispatch-thread");

function RestoredThreadControls(props: {
  onProviderModelSelect: ComponentProps<typeof ComposerControlsBar>["onProviderModelSelect"];
}) {
  const [modelPickerOpen] = useState(() => createStore(() => false));
  return (
    <ComposerControlsBar
      environmentId={environmentId}
      workspaceCwd={null}
      routeKind="server"
      routeThreadRef={{ environmentId, threadId }}
      draftId={null}
      selectedProvider={driver}
      selectedInstanceId={instanceId}
      selectedModel={agent.model}
      selectedProviderModels={[...models]}
      composerModelOptions={{ [instanceId]: agent.options }}
      reportedModelSelection={null}
      promptUltrathink="none"
      onPromptEdit={() => {}}
      effortDisplay="label"
      permissionsShownInStrip
      compatibleRuntimeMode="full-access"
      defaultRuntimeMode="full-access"
      compatibleRuntimeModeOptions={[]}
      handleRuntimeModeChange={() => {}}
      composerControlsCollapsed={false}
      composerControlsHidden={false}
      restingHiddenBlockCount={0}
      iconOnlyBlockCount={0}
      showProviderUnavailable={false}
      providerSetupInstanceId={undefined}
      onOpenProviderSetup={() => {}}
      onAddProvider={undefined}
      providerCatalogPending={false}
      isSendBusy={false}
      multipleModelsEnabled={false}
      multipleModelSelections={null}
      onMultipleModelSelectionsChange={() => {}}
      selectedModelSelection={agent}
      onProviderModelSelect={props.onProviderModelSelect}
      activeThreadModelSelection={agent}
      selectedModelForPickerWithCustomFallback={agent.model}
      lockedProvider={null}
      lockedContinuationGroupKey={null}
      providerInstanceEntries={entries}
      keybindings={[]}
      modelOptionsByInstance={
        new Map([[instanceId, [{ slug: agent.model, name: "Gemini 4 Neon", isCustom: false }]]])
      }
      terminalOpen={false}
      modelPickerOpen={modelPickerOpen}
      modelPickerIconClassName={undefined}
      getModelDisabledReason={() => null}
      // The orchestrator list is empty: only the thread's own agent is left to offer.
      autoDispatchAgents={[agent]}
      autoDispatchThreadAgent={agent}
      autoDispatchThreadId={threadId}
    />
  );
}

it("opens a restored thread on its own auto dispatch agent, which can be left and picked again", async () => {
  const onProviderModelSelect = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <RestoredThreadControls onProviderModelSelect={onProviderModelSelect} />
    </AppAtomRegistryProvider>,
  );
  const trigger = screen.getByRole("button", { name: /Gemini 4 Neon/ }).first();
  const sunbringerTab = page.getByRole("button", { name: "Sunbringer", exact: true });
  const row = page.getByRole("option", { name: /Gemini 4 Neon/ });
  const effortLock = page.getByText("Set in Auto dispatch.");

  await userEvent.click(trigger);
  await expect.element(sunbringerTab).toHaveAttribute("aria-pressed", "true");
  await expect.element(row).toHaveAttribute("aria-selected", "true");
  await expect.element(effortLock).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Antigravity", exact: true }));
  await userEvent.click(row);
  expect(onProviderModelSelect).toHaveBeenLastCalledWith(instanceId, agent.model, undefined);
  await expect.element(effortLock).not.toBeInTheDocument();

  await userEvent.click(sunbringerTab);
  await expect.element(row).toHaveAttribute("aria-selected", "false");
  await userEvent.click(row);
  expect(onProviderModelSelect).toHaveBeenLastCalledWith(instanceId, agent.model, {
    modelOptions: agent.options,
  });
  await userEvent.click(trigger);
  await expect.element(effortLock).toBeVisible();
});
