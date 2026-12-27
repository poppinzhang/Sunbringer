import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const GLM_ZCODE_DRIVER_KIND = ProviderDriverKind.make("glmZcode");
export const GlmZcodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Command",
        description: "Path to the GLM ZCode app bundle, zcode.cjs runtime, or CLI binary.",
        providerSettingsForm: { placeholder: "ZCode.app or zcode.cjs", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config folder",
        description: "Where GLM ZCode keeps its settings and sessions. Sets ZCODE_DATA_BASE_DIR.",
        providerSettingsForm: { placeholder: "~/.zcode", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "homePath"] },
);
export type GlmZcodeSettings = typeof GlmZcodeSettings.Type;
