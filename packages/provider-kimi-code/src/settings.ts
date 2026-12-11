import {
  CustomModelSetting,
  ProviderDriverKind,
  TrimmedString,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const KIMI_CODE_DRIVER_KIND = ProviderDriverKind.make("kimiCode");

export const KimiCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("kimi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Kimi Code (kimi) binary.",
        providerSettingsForm: { placeholder: "kimi", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "KIMI_CODE_HOME path",
        description: "Custom Kimi Code home directory. Keeps sessions and credentials separate.",
        providerSettingsForm: { placeholder: "~/.kimi-code", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath"],
  },
);
export type KimiCodeSettings = typeof KimiCodeSettings.Type;
