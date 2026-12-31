import { isSameAgent } from "@t3tools/client-runtime/auto-dispatch";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { type M, mSource } from "gt-react-native";

import { buildModelOptions, type ModelOption } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";

/** The models an agent's picker offers: all but those the group's other agents hold. */
export function autoDispatchPickerModels(
  config: ServerConfig | null,
  projectId: ProjectId | null,
  agent: ModelSelection | null,
  others: ReadonlyArray<ModelSelection>,
): ReadonlyArray<ModelOption> {
  return buildModelOptions(config, agent, undefined, projectId).filter(
    ({ selection }) => !others.some((other) => isSameAgent(other, selection)),
  );
}

/** How a group's row shows an agent. `option` is undefined for a model hidden from the pickers. */
export function describeAutoDispatchAgent(
  config: ServerConfig | null,
  projectId: ProjectId | null,
  agent: ModelSelection,
  m: M = mSource,
) {
  const isAgent = ({ selection }: ModelOption) => isSameAgent(selection, agent);
  // The catalog built without a fallback is shared by every row; a model it lacks needs its own.
  const option =
    buildModelOptions(config, null, undefined, projectId).find(isAgent) ??
    buildModelOptions(config, agent, undefined, projectId).find(isAgent);
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option?.capabilities,
    selections: agent.options,
  });
  const options = buildTraitsTriggerDisplay(
    {
      descriptors,
      primarySelectDescriptorId:
        getPromptControlledTraits(descriptors, "").primarySelectDescriptor?.id ?? null,
      ultrathinkPromptControlled: false,
      modelSelection: agent,
    },
    m,
  ).label;
  return {
    option,
    name: option?.label ?? agent.model,
    description: [option?.providerLabel ?? agent.instanceId, options].filter(Boolean).join(" · "),
  };
}
