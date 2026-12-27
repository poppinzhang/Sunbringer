import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { MiniMaxCodeSettings } from "./settings.ts";

export const miniMaxCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimaxCode"),
  label: "MiniMax Code",
  featured: false,
  quotaRequiresUsageAccess: true,
  settingsSchema: MiniMaxCodeSettings,
  signInKey: {
    name: "MCODE_PROVIDER_API_KEY",
    label: "M Plan API key",
    placeholder: "sk-cp-…",
    action: "Use API key",
    choice: "Sign in, or use an API key.",
  },
  // Source: https://cdn.hailuoai.video/open-hailuo-video-web/public_assets/agent-archon/download/2026-09-25/content-symbol.webp
  icon: {
    image: "provider-minimax-code/src/icon.png",
    fill: { light: "#0073FF", dark: "#0073FF" },
  },
});
