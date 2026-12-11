import { defineProviderClient } from "@t3tools/provider-core/client";
import { KIMI_CODE_DRIVER_KIND, KimiCodeSettings } from "./settings.ts";

export const kimiCodeClient = defineProviderClient({
  driverKind: KIMI_CODE_DRIVER_KIND,
  label: "Kimi Code",
  quotaRequiresUsageAccess: true,
  acpRegistryAgentIds: ["kimi", "kimi-cli", "kimi-code"],
  settingsSchema: KimiCodeSettings,
  environmentFields: [
    {
      name: "KIMI_API_KEY",
      label: "Kimi API key",
      description: "Use an API key for this instance in place of a Kimi Code subscription.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  // Source: https://github.com/MoonshotAI/kimi-code/blob/b2bed32848cd82257ab4142b8225a7ef4f5985e9/scripts/icon-tools/brand/Original%20Logo.svg
  icon: {
    image: "provider-kimi-code/src/icon.png",
    fill: { light: "#117DFB", dark: "#117DFB" },
  },
});
