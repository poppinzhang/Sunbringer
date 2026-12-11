import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { MiniMaxCodeSettings } from "./settings.ts";

export const miniMaxCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimaxCode"),
  label: "MiniMax Code",
  featured: false,
  quotaRequiresUsageAccess: true,
  settingsSchema: MiniMaxCodeSettings,
  environmentFields: [
    {
      name: "MCODE_PROVIDER_API_KEY",
      label: "M Plan API key",
      placeholder: "sk-cp-…",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#202124", dark: "#f4f4f5" },
    paths: [{ d: "M2 4h3v16H2zm5 9 5-7 5 7-2.4 1.7L12 11l-2.6 3.7zM19 4h3v16h-3z" }],
  },
});
