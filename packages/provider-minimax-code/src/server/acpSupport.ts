import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as Acp from "effect-acp/compat";

export const driverKind = ProviderDriverKind.make("minimaxCode");
export const supportedRuntimeModes = ["approval-required", "auto", "full-access"] as const;

export function permissionMode(policy: ProviderAdapterRuntimePolicy) {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) return "default";
  switch (policy.runtimeMode) {
    case "full-access":
      return "bypassPermissions";
    case "auto":
      return "auto";
    default:
      return "default";
  }
}

export function sessionModels(
  options: ReadonlyArray<Acp.SessionConfigOption>,
  previous: ReadonlyArray<ServerProviderModel>,
) {
  const option = options.find((entry) => entry.category === "model");
  if (option?.type !== "select") return undefined;
  const descriptors = acpProviderOptionDescriptors({
    configOptions: options.filter((entry) => entry.category === "thought_level"),
    modeState: undefined,
  });
  return flattenSelectChoices(option.options).map(({ value, name }): ServerProviderModel => ({
    slug: value,
    name,
    isCustom: false,
    capabilities:
      value === option.currentValue
        ? createModelCapabilities({ optionDescriptors: descriptors })
        : (previous.find((model) => model.slug === value)?.capabilities ??
          createModelCapabilities({ optionDescriptors: [] })),
  }));
}
