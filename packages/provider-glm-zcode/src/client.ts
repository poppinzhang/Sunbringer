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
  // Original glyph, not Z.ai's or ZCode's logo: a plain block Z. Bar edges sit on a 1.5-unit grid,
  // which lands on whole pixels at 16px and in the 64px mobile chip image. The diagonal is a touch
  // heavier than the 3-unit bars so all three strokes read as one weight.
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#171717", dark: "#FAFAFA" },
    paths: [{ d: "M4.5 3h15v3L8.75 18H19.5v3h-15v-3L15.25 6H4.5z" }],
  },
});
