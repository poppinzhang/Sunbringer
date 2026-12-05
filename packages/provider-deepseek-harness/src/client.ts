/**
 * Browser-safe DeepSeek Harness client definition for web and mobile.
 *
 * @module provider-deepseek-harness/client
 */
import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { DeepSeekHarnessSettings } from "./settings.ts";

export const deepSeekHarnessClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("deepseekHarness"),
  label: "DeepSeek Harness",
  featured: false,
  settingsSchema: DeepSeekHarnessSettings,
  environmentFields: [
    {
      name: "DEEPSEEK_API_KEY",
      label: "DeepSeek API key",
      description:
        "Optional. Authenticates with the DeepSeek API instead of a saved DeepSeek Harness account login.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  // Original neutral geometric glyph (octagonal harness frame with hollow diamond core).
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#171717", dark: "#FAFAFA" },
    paths: [
      {
        d: "M8.5 2h7l6.5 6.5v7L15.5 22h-7L2 15.5v-7L8.5 2ZM9.5 4.4 4.4 9.5v5l5.1 5.1h5l5.1-5.1v-5L14.5 4.4h-5Z",
        fillRule: "evenodd",
      },
      {
        d: "M12 7.2 16.8 12 12 16.8 7.2 12 12 7.2Zm0 2.9L10.1 12 12 13.9 13.9 12 12 10.1Z",
        fillRule: "evenodd",
      },
    ],
  },
});
