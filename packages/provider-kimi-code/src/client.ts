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
  // Original glyph, not Kimi's logo: a stem and a crescent that together read as a K. Both
  // subpaths wind the same way, so their overlap at the stem fills instead of cutting a hole.
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#171717", dark: "#FAFAFA" },
    paths: [{ d: "M6 3v18h3V3zM15.86 3A9.25 9.25 0 0 0 15.86 21H19A9.6 9.6 0 0 1 19 3z" }],
  },
});
