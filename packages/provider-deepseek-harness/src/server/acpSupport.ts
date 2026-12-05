import {
  ProviderDriverKind,
  ProviderSetupError,
  type ModelSelection,
  type ProviderApprovalOption,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchemaV1 from "effect-acp/schema-v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { DeepSeekHarnessSettings } from "../settings.ts";

export const DEEPSEEK_HARNESS_DRIVER_KIND = ProviderDriverKind.make("deepseekHarness");
export const DEEPSEEK_HARNESS_DEFAULT_MODEL = "default";
export const DEEPSEEK_HARNESS_OFFICIAL_PROVIDER = "deepseek-official";
export const DEEPSEEK_HARNESS_ACCOUNT_PROVIDER = "deepseek-account";
const DEEPSEEK_HARNESS_PREFERRED_DEFAULT_MODEL_ID = "deepseek-flash";
const DEEPSEEK_HARNESS_STALE_DEFAULT_MODEL_ID = "deepseek-v4-flash";
export const DEEPSEEK_HARNESS_USAGE_URL = "https://platform.deepseek.com/usage";
export const DEEPSEEK_HARNESS_SIGN_IN_MESSAGE =
  "DeepSeek Harness is not signed in. Sign in with `dsh web` or the DeepSeek Harness desktop app, or set DEEPSEEK_API_KEY in provider settings.";
export const DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE =
  "DeepSeek balance or rate limit reached. Check your balance at https://platform.deepseek.com/usage.";

/**
 * `dsh` enforces three start-time sandbox modes (`read-only`, `workspace-write`,
 * `danger-full-access`) with no in-session mode switch and no auto-review mode.
 * `read-only` asks for every mutation; `workspace-write` auto-accepts workspace edits and
 * sandboxed commands while asking on escape; `danger-full-access` runs unconfined with `never`.
 */
export const DEEPSEEK_HARNESS_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

export type DeepSeekHarnessPermissionMode = "read-only" | "workspace-write" | "danger-full-access";

const SUNBRINGER_MCP_SERVER_NAME = "t3-code";
const VALID_DSH_MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const decodeModelTuple = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

export type DeepSeekHarnessSessionConfigOption =
  | EffectAcpSchema.SessionConfigOption
  | EffectAcpSchemaV1.SessionConfigOption;

type CompatConfigSelectGroup = Extract<
  EffectAcpSchema.SessionConfigSelectOptions,
  ReadonlyArray<{ readonly groupId: string }>
>[number];

function isSelectOption(
  candidate:
    | EffectAcpSchema.SessionConfigSelectOption
    | CompatConfigSelectGroup
    | EffectAcpSchemaV1.SessionConfigSelectGroup,
): candidate is EffectAcpSchema.SessionConfigSelectOption {
  return "value" in candidate;
}

/**
 * `effect-acp` forwards ACP v1 `SessionConfigSelectGroup` objects with `group` unchanged at
 * runtime; normalize them onto the compat `groupId` shape used by shared ACP helpers.
 */
export function normalizeDeepSeekHarnessConfigOptions(
  configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined {
  if (configOptions == null) return undefined;
  return configOptions.map((option): EffectAcpSchema.SessionConfigOption => {
    if (option.type !== "select") return option;
    const flatOptions: Array<EffectAcpSchema.SessionConfigSelectOption> = [];
    const groupedOptions: Array<CompatConfigSelectGroup> = [];
    for (const candidate of option.options) {
      if (isSelectOption(candidate)) {
        flatOptions.push(candidate);
      } else if ("groupId" in candidate) {
        groupedOptions.push(candidate);
      } else {
        const { group, _meta, ...rest } = candidate;
        groupedOptions.push({
          ...rest,
          groupId: group,
          ...(_meta === undefined ? {} : { _meta }),
        });
      }
    }
    return {
      ...option,
      options:
        groupedOptions.length === 0
          ? flatOptions
          : [
              ...groupedOptions,
              ...(flatOptions.length > 0 ? [{ groupId: "", name: "", options: flatOptions }] : []),
            ],
    };
  });
}

export function parseDeepSeekHarnessCliVersion(output: string): string | null {
  const match = output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match?.[1] ?? null;
}

export function deepSeekHarnessPermissionMode(
  policy: ProviderAdapterV2RuntimePolicy,
): DeepSeekHarnessPermissionMode {
  const sandboxType =
    Predicate.isObject(policy.sandboxPolicy) && typeof policy.sandboxPolicy.type === "string"
      ? policy.sandboxPolicy.type
      : undefined;
  if (sandboxType === "readOnly") {
    return "read-only";
  }
  const allowsFullAccess =
    policy.runtimeMode === "full-access" &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    (policy.sandboxPolicy === undefined ||
      policy.sandboxPolicy === null ||
      sandboxType === "dangerFullAccess");
  if (allowsFullAccess) {
    return "danger-full-access";
  }
  const allowsWorkspaceWrite =
    (policy.runtimeMode === "auto-accept-edits" ||
      (policy.runtimeMode === "full-access" && sandboxType === "workspaceWrite")) &&
    (policy.approvalPolicy === undefined ||
      policy.approvalPolicy === "on-request" ||
      policy.approvalPolicy === "on-failure") &&
    (policy.sandboxPolicy === undefined ||
      policy.sandboxPolicy === null ||
      sandboxType === "workspaceWrite");
  if (allowsWorkspaceWrite) {
    return "workspace-write";
  }
  return "read-only";
}

export function deepSeekHarnessPermissionDisposition(
  policy: ProviderAdapterV2RuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  // Under confined modes, dsh only asks when a tool escalates past its standing sandbox.
  if (deepSeekHarnessPermissionMode(policy) !== "danger-full-access") {
    return "ask";
  }
  return acpPermissionDisposition(policy, request);
}

/** `dsh --profile acp` offers only one-shot allow/reject options (`allow_once` / `reject_once`). */
export function deepSeekHarnessApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const options: ProviderApprovalOption[] = [];
  const seen = new Set<ProviderApprovalOption["decision"]>();
  for (const option of request.options) {
    const decision =
      option.kind === "allow_once"
        ? "accept"
        : option.kind === "reject_once"
          ? "decline"
          : undefined;
    if (decision === undefined || seen.has(decision)) continue;
    seen.add(decision);
    options.push({ decision, label: option.name });
  }
  if (!seen.has("cancel")) {
    options.push({ decision: "cancel", label: "Cancel" });
  }
  return options;
}

export function resolveDeepSeekHarnessHomePath(
  settings: Pick<DeepSeekHarnessSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
): string | undefined {
  const configured = settings.homePath.trim();
  if (configured.length > 0) {
    return expandHomePath(configured, homeDirectory);
  }
  const inherited = environment.DSH_HOME?.trim() ?? "";
  return inherited.length > 0 ? expandHomePath(inherited, homeDirectory) : undefined;
}

export function buildDeepSeekHarnessEnvironment(input: {
  readonly settings: Pick<DeepSeekHarnessSettings, "homePath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
}): NodeJS.ProcessEnv {
  const dshHome = resolveDeepSeekHarnessHomePath(
    input.settings,
    input.environment,
    input.homeDirectory,
  );
  return {
    ...input.environment,
    ...(dshHome === undefined ? {} : { DSH_HOME: dshHome }),
    ...(input.runtimePolicy === undefined
      ? {}
      : { DSH_PERMISSION_MODE: deepSeekHarnessPermissionMode(input.runtimePolicy) }),
  };
}

// User `cordis.patch.yml` (`defaultPreset`, `sandbox-policy`, `approval`) overrides
// `DSH_PERMISSION_MODE`; passing `--patch` applies after user patches so the selected mode wins.
export function deepSeekHarnessPermissionPatchYaml(mode: DeepSeekHarnessPermissionMode): string {
  const approval = mode === "danger-full-access" ? "never" : "ask";
  return [
    "- id: sandbox-policy",
    "  config:",
    `    mode: ${mode}`,
    "- id: approval",
    "  config:",
    `    policy: ${approval}`,
    "- id: permission",
    "  config:",
    `    defaultPreset: ${mode}`,
    "    presets:",
    "      read-only:",
    "        sandbox: read-only",
    "        approval: ask",
    "      workspace-write:",
    "        sandbox: workspace-write",
    "        approval: ask",
    "      danger-full-access:",
    "        sandbox: danger-full-access",
    "        approval: never",
    "",
  ].join("\n");
}

export function buildDeepSeekHarnessAcpSpawnInput(input: {
  readonly settings: Pick<DeepSeekHarnessSettings, "binaryPath" | "homePath">;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly permissionPatchPath?: string;
}): AcpSessionRuntime.AcpSpawnInput {
  const command = input.settings.binaryPath.trim() || "dsh";
  const env = buildDeepSeekHarnessEnvironment({
    settings: input.settings,
    environment: input.environment,
    homeDirectory: input.homeDirectory,
    runtimePolicy: input.runtimePolicy,
  });
  return {
    command,
    args: [
      "--profile",
      "acp",
      ...(input.permissionPatchPath === undefined ? [] : ["--patch", input.permissionPatchPath]),
    ],
    cwd: input.cwd,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export interface DeepSeekHarnessModelChoice {
  readonly value: string;
  readonly name: string;
  readonly provider: string;
  readonly modelId: string;
  readonly groupName: string;
  readonly description?: string;
}

export interface DeepSeekHarnessModelOptionsAnalysis {
  readonly optionId: string | undefined;
  readonly currentValue: string | undefined;
  readonly allValues: ReadonlyArray<string>;
  readonly discoveredModels: ReadonlyArray<DeepSeekHarnessModelChoice>;
  readonly hasRealCatalog: boolean;
  readonly discoveredProviders: ReadonlyArray<string>;
  readonly preferredDefaultValue: string | undefined;
}

export function parseDeepSeekHarnessModelValue(
  value: string,
): readonly [provider: string, modelId: string] | undefined {
  const decoded = decodeModelTuple(value);
  if (Option.isNone(decoded)) return undefined;
  const [provider, modelId] = decoded.value;
  return provider.trim().length > 0 && modelId.trim().length > 0
    ? ([provider, modelId] as const)
    : undefined;
}

function isSyntheticFallbackEntry(input: {
  readonly value: string;
  readonly name: string;
  readonly description: string | null | undefined;
  readonly currentValue: string;
  readonly provider: string;
  readonly modelId: string;
  readonly groupName: string | undefined;
  readonly groupOptionCount: number;
}): boolean {
  if (input.value !== input.currentValue) return false;
  if (input.description != null && input.description.trim().length > 0) return false;
  if (input.name.trim() !== input.modelId) return false;
  if (
    input.provider === DEEPSEEK_HARNESS_OFFICIAL_PROVIDER ||
    input.provider === DEEPSEEK_HARNESS_ACCOUNT_PROVIDER
  ) {
    return (
      input.modelId === DEEPSEEK_HARNESS_STALE_DEFAULT_MODEL_ID || input.groupOptionCount === 1
    );
  }
  return input.groupOptionCount === 1 && input.groupName?.trim() === input.provider;
}

/**
 * `dsh-acp` always prepends the session's `currentValue` (for example stale
 * `["deepseek-official","deepseek-v4-flash"]`, or a resumed `deepseek-account` selection after
 * sign-out) into `configOptions` even when that route discovered zero models.
 */
export function analyzeDeepSeekHarnessModelOptions(
  configOptions: ReadonlyArray<DeepSeekHarnessSessionConfigOption> | null | undefined,
): DeepSeekHarnessModelOptionsAnalysis {
  const modelOption = findModelConfigOption(normalizeDeepSeekHarnessConfigOptions(configOptions));
  if (modelOption === undefined) {
    return {
      optionId: undefined,
      currentValue: undefined,
      allValues: [],
      discoveredModels: [],
      hasRealCatalog: false,
      discoveredProviders: [],
      preferredDefaultValue: undefined,
    };
  }

  const allValues: string[] = [];
  const discoveredModels: DeepSeekHarnessModelChoice[] = [];
  const discoveredProviders: string[] = [];
  const seenProviders = new Set<string>();
  const seenValues = new Set<string>();

  const pushEntry = (
    entry: EffectAcpSchema.SessionConfigSelectOption,
    groupId: string | undefined,
    groupName: string | undefined,
    groupOptionCount: number,
  ) => {
    const value = entry.value.trim();
    if (value.length === 0 || seenValues.has(value)) return;
    seenValues.add(value);
    allValues.push(value);
    const parsed = parseDeepSeekHarnessModelValue(value);
    const provider = parsed?.[0] ?? groupId ?? DEEPSEEK_HARNESS_OFFICIAL_PROVIDER;
    const modelId = parsed?.[1] ?? value;
    if (
      isSyntheticFallbackEntry({
        value,
        name: entry.name,
        description: entry.description,
        currentValue: modelOption.currentValue,
        provider,
        modelId,
        groupName,
        groupOptionCount,
      })
    ) {
      return;
    }
    const resolvedGroupName = (groupName ?? provider).trim() || provider;
    const description = entry.description?.trim();
    discoveredModels.push({
      value,
      name: entry.name.trim() || modelId,
      provider,
      modelId,
      groupName: resolvedGroupName,
      ...(description ? { description } : {}),
    });
    if (!seenProviders.has(provider)) {
      seenProviders.add(provider);
      discoveredProviders.push(provider);
    }
  };

  for (const candidate of modelOption.options) {
    if ("value" in candidate) {
      pushEntry(candidate, undefined, undefined, modelOption.options.length);
    } else {
      for (const entry of candidate.options) {
        pushEntry(entry, candidate.groupId, candidate.name, candidate.options.length);
      }
    }
  }

  const hasRealCatalog = discoveredModels.length > 0;
  // `dsh-acp` starts sessions on `["deepseek-official","deepseek-v4-flash"]`, which is absent from
  // its own catalog and fails for account-only logins. Pick a stable default from discovered
  // models so `Default` and `isDefault` do not drift with whichever session last reported options.
  let preferredDefaultValue: string | undefined;
  if (hasRealCatalog) {
    const pickForProvider = (providerId: string) => {
      const entries = discoveredModels.filter((entry) => entry.provider === providerId);
      return (
        entries.find((entry) => entry.modelId === DEEPSEEK_HARNESS_PREFERRED_DEFAULT_MODEL_ID) ??
        entries[0]
      );
    };
    preferredDefaultValue = (
      pickForProvider(DEEPSEEK_HARNESS_OFFICIAL_PROVIDER) ??
      pickForProvider(DEEPSEEK_HARNESS_ACCOUNT_PROVIDER) ??
      discoveredModels[0]
    )?.value;
  }

  return {
    optionId: modelOption.id,
    currentValue: modelOption.currentValue,
    allValues,
    discoveredModels,
    hasRealCatalog,
    discoveredProviders,
    preferredDefaultValue,
  };
}

export const applyDeepSeekHarnessModelSelection = Effect.fn("DeepSeekHarness.applyModelSelection")(
  function* (input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setConfigOption"
    >;
    readonly modelSelection: ModelSelection;
  }): Effect.fn.Return<string | undefined, EffectAcpErrors.AcpError> {
    const analysis = analyzeDeepSeekHarnessModelOptions(yield* input.runtime.getConfigOptions);
    if (analysis.optionId === undefined) {
      return undefined;
    }

    const requested = input.modelSelection.model.trim();
    const isDefault = requested.length === 0 || requested === DEEPSEEK_HARNESS_DEFAULT_MODEL;
    if (isDefault) {
      const target = analysis.preferredDefaultValue;
      if (target !== undefined && target !== analysis.currentValue) {
        yield* input.runtime.setConfigOption(analysis.optionId, target);
        return target;
      }
      return analysis.currentValue;
    }

    let resolved: string | undefined;
    if (analysis.allValues.includes(requested)) {
      resolved = requested;
    } else {
      const preferredProvider =
        analysis.preferredDefaultValue === undefined
          ? undefined
          : parseDeepSeekHarnessModelValue(analysis.preferredDefaultValue)?.[0];
      const matches = analysis.discoveredModels.filter((entry) => entry.modelId === requested);
      resolved = (matches.find((entry) => entry.provider === preferredProvider) ?? matches[0])
        ?.value;
    }

    if (resolved === undefined) {
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `DeepSeek Harness does not offer model "${requested}".`,
      });
    }

    if (resolved !== analysis.currentValue) {
      yield* input.runtime.setConfigOption(analysis.optionId, resolved);
    }
    return resolved;
  },
);

function inferDeepSeekHarnessToolKind(
  toolName: string,
  rawInput: unknown,
): EffectAcpSchema.ToolKind | undefined {
  switch (toolName.trim().toLowerCase()) {
    case "read":
    case "read_image":
      return "read";
    case "write":
    case "edit":
    case "apply_patch":
      return "edit";
    case "str_replace_editor": {
      const command =
        Predicate.isObject(rawInput) && typeof rawInput.command === "string"
          ? rawInput.command.trim().toLowerCase()
          : undefined;
      return command === "view" ? "read" : "edit";
    }
    case "bash":
    case "pwsh":
      return "execute";
    case "glob":
    case "grep":
    case "web_search":
      return "search";
    case "web_fetch":
      return "fetch";
    default:
      return undefined;
  }
}

function extractApplyPatchLocations(
  rawInput: unknown,
): ReadonlyArray<EffectAcpSchema.ToolCallLocation> | undefined {
  if (!Predicate.isObject(rawInput) || typeof rawInput.input !== "string") return undefined;
  const locations: EffectAcpSchema.ToolCallLocation[] = [];
  const seen = new Set<string>();
  for (const match of rawInput.input.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) {
    const filePath = match[1]?.trim();
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      locations.push({ path: filePath });
    }
  }
  return locations.length > 0 ? locations : undefined;
}

function normalizeWebSearchRawInput(rawInput: unknown): unknown {
  if (!Predicate.isObject(rawInput)) return rawInput;
  if (typeof rawInput.query === "string" && rawInput.query.trim().length > 0) return rawInput;
  if (!Array.isArray(rawInput.queries)) return rawInput;
  const joined = rawInput.queries
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
    .join(" · ");
  if (joined.length === 0) return rawInput;
  return { ...rawInput, query: joined };
}

/**
 * `dsh-acp` sends `kind: "other"` for every tool call and places the tool name in `title`.
 * This infers ACP `ToolKind` from the known `dsh` tool names and remembers each call's name
 * across follow-up `tool_call_update` notifications.
 */
export function makeDeepSeekHarnessSessionUpdateNormalizer() {
  const toolNamesByCall = new Map<string, string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification => {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }

    const key = `${notification.sessionId}\n${update.toolCallId}`;
    const title = typeof update.title === "string" ? update.title.trim() : "";
    if (title.length > 0) {
      toolNamesByCall.set(key, title);
    }
    const toolName = title || toolNamesByCall.get(key) || "";
    if (update.status === "completed" || update.status === "failed") {
      toolNamesByCall.delete(key);
    }
    if (toolName.length === 0) {
      return notification;
    }

    const inferredKind =
      update.kind == null || update.kind === "other"
        ? inferDeepSeekHarnessToolKind(toolName, update.rawInput)
        : undefined;
    const normalizedRawInput =
      toolName.toLowerCase() === "web_search"
        ? normalizeWebSearchRawInput(update.rawInput)
        : update.rawInput;
    const patchLocations =
      toolName.toLowerCase() === "apply_patch" &&
      (update.locations === undefined || update.locations === null || update.locations.length === 0)
        ? extractApplyPatchLocations(normalizedRawInput)
        : undefined;

    if (
      inferredKind === undefined &&
      normalizedRawInput === update.rawInput &&
      patchLocations === undefined
    ) {
      return notification;
    }

    return {
      ...notification,
      update: {
        ...update,
        ...(inferredKind === undefined ? {} : { kind: inferredKind }),
        ...(normalizedRawInput === update.rawInput ? {} : { rawInput: normalizedRawInput }),
        ...(patchLocations === undefined ? {} : { locations: [...patchLocations] }),
      },
    };
  };
}

function extractAcpErrorText(cause: unknown): string {
  const parts: string[] = [];
  if (isAcpRequestError(cause)) {
    parts.push(cause.errorMessage);
    if (isErrorDetails(cause.data)) {
      parts.push(cause.data.details);
    } else if (typeof cause.data === "string") {
      parts.push(cause.data);
    }
  } else if (cause instanceof Error) {
    parts.push(cause.message);
  } else if (typeof cause === "string") {
    parts.push(cause);
  }
  return parts.join("\n").trim();
}

export function isDeepSeekHarnessSunbringerMcpError(error: EffectAcpErrors.AcpError): boolean {
  if (!isAcpRequestError(error) || error.code !== -32603) return false;
  return /mcp-client\(t3-code\)/i.test(extractAcpErrorText(error));
}

// `dsh` forwards only provider `error.message` text over ACP (dropping HTTP status and type
// unless the body is empty), so patterns anchor on installed `dsh` source strings first and
// fall back to best-effort provider wording second.
export function isDeepSeekHarnessSignInRequiredError(cause: unknown): boolean {
  const text = extractAcpErrorText(cause);
  if (text.length === 0) return false;
  return (
    /no api key for provider route/i.test(text) ||
    /the api key resolved from\b[^\n]*(?:is blank|contains characters no http header can carry)/i.test(
      text,
    ) ||
    /sign in to deepseek/i.test(text) ||
    /deepseek\s+(?:messages\s+request\s+failed|files\s+api\s+error)\s*\(\s*(?:http\s+)?(?:401|403)\s*\)/i.test(
      text,
    ) ||
    /\b(?:MISSING_CREDENTIAL|INVALID_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID)\b/i.test(
      text,
    ) ||
    /\b(?:http|status(?:\s+code)?)\s*(?:401|403)\b/i.test(text) ||
    /authentication\s+fails?\b/i.test(text) ||
    /\bauthentication_error\b/i.test(text) ||
    /\binvalid\s+api[\s_-]*key\b/i.test(text) ||
    /\bapi[\s_-]*key\b[^\n]{0,80}\b(?:invalid|revoked|expired|missing|incorrect)\b/i.test(text) ||
    /\b(?:invalid|expired|revoked)\s+(?:access\s+)?token\b/i.test(text) ||
    /\bunauthorized\b/i.test(text)
  );
}

export function isDeepSeekHarnessUsageLimitError(cause: unknown): boolean {
  const text = extractAcpErrorText(cause);
  if (text.length === 0) return false;
  return (
    /deepseek\s+(?:messages\s+request\s+failed|files\s+api\s+error)\s*\(\s*(?:http\s+)?(?:402|429)\s*\)/i.test(
      text,
    ) ||
    /insufficient\s+(?:quota|balance|credits?)\b/i.test(text) ||
    /(?:quota|usage\s+limit)\s+(?:exceeded|exhausted|reached)\b/i.test(text) ||
    /exceed(?:ed|s)?\b[^\n]{0,60}\bquota\b/i.test(text) ||
    /(?:balance|credits?)\s+(?:exhausted|depleted)\b/i.test(text) ||
    /out\s+of\s+(?:credits?|budget)\b/i.test(text) ||
    /\b(?:http|status(?:\s+code)?)\s*(?:402|429)\b/i.test(text) ||
    /\brate[\s_-]*limit(?:ed|s|\s+(?:reached|exceeded|error))?\b/i.test(text) ||
    /\btoo\s+many\s+requests\b/i.test(text) ||
    /\bpayment\s+required\b/i.test(text)
  );
}

export function deepSeekHarnessPromptFailure(cause: unknown) {
  const code = isAcpRequestError(cause) ? String(cause.code) : undefined;
  if (isDeepSeekHarnessSignInRequiredError(cause)) {
    return makeProviderFailure({
      cause,
      class: "provider_error",
      message: DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
      ...(code === undefined ? {} : { code }),
    });
  }
  if (isDeepSeekHarnessUsageLimitError(cause)) {
    return makeProviderFailure({
      cause,
      class: "usage_limit",
      message: DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE,
      ...(code === undefined ? {} : { code }),
    });
  }
  if (isAcpRequestError(cause)) {
    const cleaned = cause.errorMessage.replace(/^Internal error:\s*turn failed:\s*/i, "").trim();
    return makeProviderFailure({
      cause,
      class: "provider_error",
      message: cleaned.length > 0 ? cleaned : cause.errorMessage,
      code: String(cause.code),
    });
  }
  return makeProviderFailure({
    cause,
    class: "provider_error",
  });
}

function hasSunbringerMcpServer(
  servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined,
): boolean {
  return servers?.some((server) => server.name === SUNBRINGER_MCP_SERVER_NAME) === true;
}

function withoutSunbringerMcpServer(
  servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined,
): ReadonlyArray<EffectAcpSchema.McpServer> {
  return (servers ?? []).filter((server) => server.name !== SUNBRINGER_MCP_SERVER_NAME);
}

export interface DeepSeekHarnessMcpServersInput {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
}

// Mirrors `dsh-acp/src/mcp.ts` (`normalizeServerName`) prefixing so startup errors map back to user names.
function dshMcpServerSlug(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 20) || "server"
  );
}

function mcpServerName(server: EffectAcpSchema.McpServer): string | undefined {
  return typeof server.name === "string" ? server.name : undefined;
}

function matchDshMcpServerByNormalizedName(
  servers: ReadonlyArray<EffectAcpSchema.McpServer>,
  normalized: string,
): EffectAcpSchema.McpServer | undefined {
  const exact = servers.find((server) => mcpServerName(server) === normalized);
  if (exact !== undefined) return exact;
  const slugMatches = servers.filter((server) => {
    const name = mcpServerName(server);
    if (name === undefined || VALID_DSH_MCP_SERVER_NAME.test(name)) return false;
    const prefix = `${dshMcpServerSlug(name)}_`;
    return normalized.startsWith(prefix) && /^[a-f0-9]{8}$/.test(normalized.slice(prefix.length));
  });
  return slugMatches.length === 1 ? slugMatches[0] : undefined;
}

function selectEffectiveDshMcpServers(
  input: DeepSeekHarnessMcpServersInput,
): ReadonlyArray<EffectAcpSchema.McpServer> {
  // `dsh` advertises `mcpCapabilities.http: true` and not `acp`, matching `AcpSessionRuntime`.
  if (input.httpMcpServers !== undefined && input.httpMcpServers.length > 0) {
    return input.httpMcpServers;
  }
  return input.mcpServers ?? [];
}

export function mapDeepSeekHarnessUserMcpError(
  error: EffectAcpErrors.AcpError,
  servers: ReadonlyArray<EffectAcpSchema.McpServer>,
  instanceId: ProviderInstanceId,
): EffectAcpErrors.AcpError {
  if (!isAcpRequestError(error) || isDeepSeekHarnessSunbringerMcpError(error)) {
    return error;
  }
  const text = extractAcpErrorText(error);
  const wrapSetupError = (detail: string) =>
    new EffectAcpErrors.AcpTransportError({
      detail,
      cause: new ProviderSetupError({
        instanceId,
        operation: "mcp",
        detail,
        cause: error,
      }),
    });

  if (error.code === -32603) {
    const match = text.match(/mcp-client\(([^)]+)\)/i);
    const normalized = match?.[1]?.trim();
    if (normalized && normalized.toLowerCase() !== SUNBRINGER_MCP_SERVER_NAME) {
      const matchedServer = matchDshMcpServerByNormalizedName(servers, normalized);
      const displayName = (matchedServer ? mcpServerName(matchedServer) : undefined) ?? normalized;
      return wrapSetupError(
        `DeepSeek Harness could not start MCP server "${displayName}". Check its configuration or disable it in MCP settings.`,
      );
    }
  }

  if (error.code === -32602) {
    const indexed = text.match(/mcpServers\[(\d+)\](?:\.\w+)?\s+([^\n]+)/);
    if (indexed !== null) {
      const index = Number(indexed[1]);
      const reason = indexed[2]?.trim().replace(/\.$/, "") ?? "is invalid";
      const server = Number.isInteger(index) ? servers[index] : undefined;
      const serverName = server ? mcpServerName(server) : undefined;
      if (serverName === SUNBRINGER_MCP_SERVER_NAME) {
        return error;
      }
      const label = serverName ? `MCP server "${serverName}"` : `MCP server #${index + 1}`;
      if (/command must be an absolute path/i.test(text)) {
        const command =
          server && "command" in server && typeof server.command === "string"
            ? server.command
            : undefined;
        const commandDetail =
          command !== undefined ? ` (command "${command}" was not found on PATH)` : "";
        return wrapSetupError(
          `DeepSeek Harness requires an absolute command path for ${label}${commandDetail}.`,
        );
      }
      return wrapSetupError(`DeepSeek Harness rejected ${label}: ${reason}.`);
    }
    const duplicate = text.match(/mcpServers contains duplicate normalized name:\s*([^\n]+)/i);
    if (duplicate?.[1]) {
      return wrapSetupError(
        `DeepSeek Harness rejected the MCP server list: duplicate normalized server name "${duplicate[1].trim()}".`,
      );
    }
  }

  return error;
}

/**
 * `dsh` fails the entire `session/new` or `session/resume` request if any MCP server cannot
 * connect. Retry without Sunbringer's `t3-code` server so sessions still work without it, while
 * surfacing failing user-configured MCP servers by name. A failed `session/new` leaves an empty
 * entry in `dsh`'s `session/list`; `dsh` omits the failed `sessionId` and exposes no `session/delete`.
 */
export function withDeepSeekHarnessMcpFallback(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  defaults: DeepSeekHarnessMcpServersInput,
  instanceId: ProviderInstanceId,
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  const defaultHasSunbringer =
    hasSunbringerMcpServer(defaults.httpMcpServers) ||
    hasSunbringerMcpServer(defaults.mcpServers) ||
    hasSunbringerMcpServer(defaults.acpMcpServers);
  const strippedDefaults: AcpSessionRuntime.AcpSessionActivationOptions = {
    mcpServers: withoutSunbringerMcpServer(defaults.mcpServers),
    acpMcpServers: withoutSunbringerMcpServer(defaults.acpMcpServers),
    httpMcpServers: withoutSunbringerMcpServer(defaults.httpMcpServers),
  };

  return {
    ...runtime,
    start: Effect.fn("DeepSeekHarness.mcpFallbackStart")(function* (
      activationOptions?: AcpSessionRuntime.AcpSessionActivationOptions,
    ) {
      const effectiveServers = selectEffectiveDshMcpServers({
        ...(activationOptions?.mcpServers !== undefined
          ? { mcpServers: activationOptions.mcpServers }
          : defaults.mcpServers !== undefined
            ? { mcpServers: defaults.mcpServers }
            : {}),
        ...(activationOptions?.httpMcpServers !== undefined
          ? { httpMcpServers: activationOptions.httpMcpServers }
          : defaults.httpMcpServers !== undefined
            ? { httpMcpServers: defaults.httpMcpServers }
            : {}),
      });
      const strippedEffectiveServers = selectEffectiveDshMcpServers(strippedDefaults);
      return yield* runtime.start(activationOptions).pipe(
        Effect.catchIf(
          (error) =>
            activationOptions === undefined &&
            defaultHasSunbringer &&
            isDeepSeekHarnessSunbringerMcpError(error),
          (error) =>
            Effect.logWarning(
              "DeepSeek Harness could not connect to Sunbringer MCP; retrying session without Sunbringer MCP.",
              { error: error.message },
            ).pipe(
              Effect.andThen(
                runtime
                  .start(strippedDefaults)
                  .pipe(
                    Effect.mapError((retryError) =>
                      mapDeepSeekHarnessUserMcpError(
                        retryError,
                        strippedEffectiveServers,
                        instanceId,
                      ),
                    ),
                  ),
              ),
            ),
        ),
        Effect.mapError((error) =>
          mapDeepSeekHarnessUserMcpError(error, effectiveServers, instanceId),
        ),
      );
    }),
    resumeSession: Effect.fn("DeepSeekHarness.mcpFallbackResume")(function* (
      sessionId: string,
      activationOptions?: AcpSessionRuntime.AcpSessionActivationOptions,
    ) {
      const effectiveHttp = activationOptions?.httpMcpServers ?? defaults.httpMcpServers;
      const effectiveStdio = activationOptions?.mcpServers ?? defaults.mcpServers;
      const effectiveAcp = activationOptions?.acpMcpServers ?? defaults.acpMcpServers;
      const includesSunbringer =
        hasSunbringerMcpServer(effectiveHttp) ||
        hasSunbringerMcpServer(effectiveStdio) ||
        hasSunbringerMcpServer(effectiveAcp);
      const effectiveServers = selectEffectiveDshMcpServers({
        ...(effectiveStdio === undefined ? {} : { mcpServers: effectiveStdio }),
        ...(effectiveHttp === undefined ? {} : { httpMcpServers: effectiveHttp }),
      });
      const strippedResume = {
        mcpServers: withoutSunbringerMcpServer(effectiveStdio),
        acpMcpServers: withoutSunbringerMcpServer(effectiveAcp),
        httpMcpServers: withoutSunbringerMcpServer(effectiveHttp),
      };
      const strippedEffectiveServers = selectEffectiveDshMcpServers(strippedResume);
      return yield* runtime.resumeSession(sessionId, activationOptions).pipe(
        Effect.catchIf(
          (error) => includesSunbringer && isDeepSeekHarnessSunbringerMcpError(error),
          (error) =>
            Effect.logWarning(
              "DeepSeek Harness could not connect to Sunbringer MCP on resume; retrying without Sunbringer MCP.",
              { sessionId, error: error.message },
            ).pipe(
              Effect.andThen(
                runtime
                  .resumeSession(sessionId, strippedResume)
                  .pipe(
                    Effect.mapError((retryError) =>
                      mapDeepSeekHarnessUserMcpError(
                        retryError,
                        strippedEffectiveServers,
                        instanceId,
                      ),
                    ),
                  ),
              ),
            ),
        ),
        Effect.mapError((error) =>
          mapDeepSeekHarnessUserMcpError(error, effectiveServers, instanceId),
        ),
      );
    }),
  };
}

export interface DeepSeekHarnessAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "spawn"
> {
  readonly instanceId: ProviderInstanceId;
  readonly settings: Pick<DeepSeekHarnessSettings, "binaryPath" | "homePath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly permissionPatchPath?: string;
}

export const makeDeepSeekHarnessAcpRuntime = Effect.fn("makeDeepSeekHarnessAcpRuntime")(function* (
  input: DeepSeekHarnessAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const {
    instanceId,
    settings,
    environment,
    homeDirectory,
    runtimePolicy,
    permissionPatchPath,
    ...runtimeOptions
  } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildDeepSeekHarnessAcpSpawnInput({
        settings,
        cwd: input.cwd,
        environment,
        homeDirectory,
        runtimePolicy,
        ...(permissionPatchPath === undefined ? {} : { permissionPatchPath }),
      }),
    }),
  );
  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(context),
  );
  return withDeepSeekHarnessMcpFallback(
    runtime,
    {
      ...(runtimeOptions.mcpServers === undefined ? {} : { mcpServers: runtimeOptions.mcpServers }),
      ...(runtimeOptions.acpMcpServers === undefined
        ? {}
        : { acpMcpServers: runtimeOptions.acpMcpServers }),
      ...(runtimeOptions.httpMcpServers === undefined
        ? {}
        : { httpMcpServers: runtimeOptions.httpMcpServers }),
    },
    instanceId,
  );
});
