import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

export const EMBEDDED_TAILNET_SERVICE_TAG = "tag:sunbringer";
export const EMBEDDED_TAILNET_SERVICE_PORT = 3773;

export const EmbeddedTailnetSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Empty uses Tailscale's default control plane; otherwise an HTTPS Headscale origin. */
  controlUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Empty derives a hostname from the environment name or OS hostname. */
  hostname: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type EmbeddedTailnetSettings = typeof EmbeddedTailnetSettings.Type;

export const DEFAULT_EMBEDDED_TAILNET_SETTINGS: EmbeddedTailnetSettings = {
  enabled: false,
  controlUrl: "",
  hostname: "",
};

export const EmbeddedTailnetSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  controlUrl: Schema.optionalKey(TrimmedString),
  hostname: Schema.optionalKey(TrimmedString),
});
export type EmbeddedTailnetSettingsPatch = typeof EmbeddedTailnetSettingsPatch.Type;

export const EmbeddedTailnetNodePhase = Schema.Literals([
  "disabled",
  "unavailable",
  "starting",
  "needsLogin",
  "needsApproval",
  "running",
  "stopped",
  "error",
]);
export type EmbeddedTailnetNodePhase = typeof EmbeddedTailnetNodePhase.Type;

export const EmbeddedTailnetStatus = Schema.Struct({
  enabled: Schema.Boolean,
  phase: EmbeddedTailnetNodePhase,
  controlUrl: Schema.String,
  hostname: Schema.optionalKey(TrimmedNonEmptyString),
  loginUrl: Schema.optionalKey(TrimmedNonEmptyString),
  magicDnsName: Schema.optionalKey(TrimmedNonEmptyString),
  tailscaleIps: Schema.Array(TrimmedNonEmptyString),
  tags: Schema.Array(TrimmedNonEmptyString),
  tagged: Schema.Boolean,
  tailnetName: Schema.optionalKey(TrimmedNonEmptyString),
  port: Schema.Int,
  binaryAvailable: Schema.Boolean,
  /** Set when CLI/env (e.g. SUNBRINGER_TAILNET) overrides the saved setting. */
  managedByEnv: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(TrimmedNonEmptyString),
});
export type EmbeddedTailnetStatus = typeof EmbeddedTailnetStatus.Type;

export const EmbeddedTailnetConfigureInput = Schema.Struct({
  enabled: Schema.Boolean,
  controlUrl: Schema.optionalKey(TrimmedString),
  hostname: Schema.optionalKey(TrimmedString),
  /** Optional transient auth key for initial enrollment; never persisted. */
  authKey: Schema.optionalKey(TrimmedString),
});
export type EmbeddedTailnetConfigureInput = typeof EmbeddedTailnetConfigureInput.Type;

export class EmbeddedTailnetOperationError extends Schema.TaggedError<EmbeddedTailnetOperationError>()(
  "EmbeddedTailnetOperationError",
  {
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Embedded Tailscale error: ${this.reason}`;
  }
}
