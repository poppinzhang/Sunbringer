import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { autoDispatchPickerModels, describeAutoDispatchAgent } from "./autoDispatchSettings.logic";

const codex = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project");
const agent = (model: string): ModelSelection => ({ instanceId: codex, model });
const effort = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ],
};

function config(settings: Partial<ServerSettings> = {}): ServerConfig {
  return {
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    providers: [
      {
        instanceId: codex,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: ["sol", "luna", "terra"].map((slug) => ({
          slug,
          name: slug.toUpperCase(),
          isCustom: false,
          capabilities: { optionDescriptors: [effort] },
        })),
      },
    ],
  } as unknown as ServerConfig;
}

it("offers an agent's own model but none the group's other agents hold", () => {
  const slugs = (current: ModelSelection | null, others: ReadonlyArray<ModelSelection>) =>
    autoDispatchPickerModels(config(), null, current, others).map((model) => model.slug);
  expect(slugs(null, [agent("sol")])).toEqual(["luna", "terra"]);
  expect(slugs(agent("sol"), [agent("luna")])).toEqual(["sol", "terra"]);
});

it("shows the options an agent runs with, and flags one its project can't use", () => {
  const high = { ...agent("sol"), options: [{ id: "effort", value: "high" }] };
  expect(describeAutoDispatchAgent(config(), null, high)).toMatchObject({
    name: "SOL",
    description: "Codex · High",
    option: { providerDriver: "codex" },
  });

  const turnedOff = config({
    projectSettingsOverrides: {
      [projectId]: { providerInstances: { [codex]: { enabled: false } } },
    },
  } as unknown as Partial<ServerSettings>);
  expect(describeAutoDispatchAgent(turnedOff, null, high).option?.isUnavailable).toBeUndefined();
  expect(describeAutoDispatchAgent(turnedOff, projectId, high)).toMatchObject({
    name: "SOL",
    option: { isUnavailable: true },
  });
});

it("still names an agent whose model is hidden from the pickers", () => {
  const hidden = config({
    providerModelPreferences: { [codex]: { hiddenModels: ["sol"], modelOrder: [] } },
  });
  expect(describeAutoDispatchAgent(hidden, null, agent("sol"))).toEqual({
    option: undefined,
    name: "sol",
    description: "codex",
  });
});
