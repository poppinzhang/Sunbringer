import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const MiniMaxCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("mcode").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "mcode", clearWhenEmpty: "omit" },
      }),
    ),
    region: Schema.Literals(["global", "cn"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("global" as const)),
      Schema.annotateKey({
        title: "Account region",
        providerSettingsForm: {
          control: "select",
          signIn: true,
          options: [
            { value: "global", label: "Global" },
            { value: "cn", label: "Mainland China" },
          ],
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["region", "binaryPath"] },
);
export type MiniMaxCodeSettings = typeof MiniMaxCodeSettings.Type;
