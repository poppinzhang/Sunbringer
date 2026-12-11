import { defineProviderClient } from "@t3tools/provider-core/client";
import { GLM_ZCODE_DRIVER_KIND, GlmZcodeSettings } from "./settings.ts";

export const glmZcodeClient = defineProviderClient({
  driverKind: GLM_ZCODE_DRIVER_KIND,
  label: "GLM ZCode",
  featured: false,
  acpRegistryAgentIds: ["zcode", "zcode-acp", "zcode-acp-server", "glm-zcode"],
  settingsSchema: GlmZcodeSettings,
  environmentFields: [
    {
      name: "ZAI_API_KEY",
      label: "Z.ai Coding Plan API key",
      description: "Optional. Use a Z.ai international Coding Plan API key instead of signing in.",
      placeholder: "Paste API key",
      sensitive: true,
    },
    {
      name: "BIGMODEL_API_KEY",
      label: "BigModel Coding Plan API key",
      description: "Optional. Use a BigModel China Coding Plan API key instead of signing in.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  // Source: https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/packages/ui/src/components/ui/ZCodeAboutLogo.tsx
  icon: {
    viewBox: "0 0 256 218",
    fill: { light: "#171717", dark: "#FAFAFA" },
    paths: [
      {
        d: "M134.4 0.130152L116.48 25.6022C113.665 29.5699 109.054 32.0019 104.064 32.0019H6.3999V0C6.3999 0.130149 134.4 0.130152 134.4 0.130152Z",
      },
      {
        d: "M256 0.130127L102.401 217.732H0L153.599 0.130127H256Z",
      },
      {
        d: "M121.601 217.732L139.65 192.134C142.465 188.166 147.076 185.734 152.067 185.734H249.604V217.736H121.601V217.732Z",
      },
    ],
  },
});
