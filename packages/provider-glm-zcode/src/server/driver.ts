import { TextGenerationError } from "@t3tools/contracts/git";
import {
  type ProviderDriver,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { GLM_ZCODE_DRIVER_KIND, GlmZcodeSettings } from "../settings.ts";
import { GlmZcodeProviderCapabilities } from "./capabilities.ts";
import { glmZcodeMaintenance } from "./maintenance.ts";
import { makeGlmZcodeProvider } from "./status.ts";

const unsupported = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "GLM ZCode does not provide application text generation.",
    }),
  );
const unsupportedTextGeneration: ProviderTextGeneration = {
  generateCommitMessage: () => unsupported("generateCommitMessage"),
  generatePrContent: () => unsupported("generatePrContent"),
  generateBranchName: () => unsupported("generateBranchName"),
  generateThreadTitle: () => unsupported("generateThreadTitle"),
  generateReviewGuide: () => unsupported("generateReviewGuide"),
  generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  generateProjectMemoryEntry: () => unsupported("generateProjectMemoryEntry"),
};
const create = Effect.fn("GlmZcodeDriver.create")(
  function* (input: ProviderDriverCreateInput<GlmZcodeSettings>) {
    const { instanceId, enabled, displayName, accentColor, environment } = input;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const instanceEnv = yield* mergeProviderInstanceEnvironment(environment, {});
    const configuredHome = input.config.homePath || instanceEnv.ZCODE_DATA_BASE_DIR?.trim();
    const homePath = configuredHome ? path.resolve(expandHomePath(configuredHome, home)) : "";
    const settings = { ...input.config, enabled, homePath };
    const continuationIdentity = {
      driverKind: GLM_ZCODE_DRIVER_KIND,
      continuationKey: homePath ? "glmZcode:home:" + homePath : "glmZcode:instance:" + instanceId,
    };
    const stamp = withInstanceIdentity({
      instanceId,
      driverKind: GLM_ZCODE_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const provider = yield* makeGlmZcodeProvider({
      instanceId,
      settings,
      environment,
      stamp,
      resolveMaintenance: () =>
        Effect.succeed(glmZcodeMaintenance(settings.binaryPath || undefined)),
    });
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: GLM_ZCODE_DRIVER_KIND,
      getCapabilities: () => Effect.succeed(GlmZcodeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeGlmZcodeAdapter }) => makeGlmZcodeAdapter({ instanceId, hooks: provider }),
    });
    return {
      instanceId,
      enabled,
      displayName,
      accentColor,
      driverKind: GLM_ZCODE_DRIVER_KIND,
      continuationIdentity,
      ...(provider.auth ? { auth: provider.auth } : {}),
      consumeResetCredit: provider.consumeResetCredit,
      snapshot: provider.snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    };
  },
  (effect, input) =>
    Effect.mapError(
      effect,
      (cause) =>
        new ProviderDriverError({
          driver: GLM_ZCODE_DRIVER_KIND,
          instanceId: input.instanceId,
          detail: "Could not initialize GLM ZCode.",
          cause,
        }),
    ),
);
export type GlmZcodeDriverEnv = Exclude<Effect.Services<ReturnType<typeof create>>, Scope.Scope>;
const decodeSettings = Schema.decodeSync(GlmZcodeSettings);
export const GlmZcodeDriver: ProviderDriver<GlmZcodeSettings, GlmZcodeDriverEnv> = {
  driverKind: GLM_ZCODE_DRIVER_KIND,
  metadata: { displayName: "GLM ZCode", supportsMultipleInstances: true },
  configSchema: GlmZcodeSettings,
  defaultConfig: () => decodeSettings({}),
  create,
};
