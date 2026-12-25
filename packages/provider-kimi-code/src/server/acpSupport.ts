import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  acpProviderOptionDescriptors,
  findModelConfigOption,
  flattenSelectChoices,
} from "@t3tools/provider-acp/server/sessionConfig";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as Acp from "effect-acp/compat";
import * as Predicate from "effect/Predicate";

export const KIMI_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export const KIMI_MODES = {
  "approval-required": "default",
  auto: "yolo",
  "full-access": "auto",
} as const satisfies Partial<Record<RuntimeMode, string>>;

export function kimiSessionModeForRuntimeMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "auto":
      return KIMI_MODES.auto;
    case "full-access":
      return KIMI_MODES["full-access"];
    default:
      return KIMI_MODES["approval-required"];
  }
}

export const KIMI_SIGN_IN_MESSAGE =
  "Sign in to Kimi Code in provider settings, or configure a Kimi API key.";
export function kimiModelId(selection: string, defaultModel: string | undefined) {
  return selection === "default"
    ? defaultModel === "default"
      ? ""
      : (defaultModel ?? "")
    : selection;
}

export function modelsFromSession(
  options: ReadonlyArray<Acp.SessionConfigOption>,
  previous: ReadonlyArray<ServerProviderModel>,
) {
  const model = findModelConfigOption(options);
  if (!model) return previous;
  const descriptors = acpProviderOptionDescriptors({
    configOptions: options.filter((option) => option.id !== "mode" && option.category !== "mode"),
    modeState: undefined,
  });
  const prior = new Map(previous.map((m) => [m.slug, m]));
  return flattenSelectChoices(model.options)
    .filter((choice) => choice.value && choice.value !== "default")
    .map((choice) => {
      const existing = prior.get(choice.value);
      return {
        ...existing,
        slug: choice.value,
        name: choice.name || choice.value,
        isCustom: false,
        capabilities:
          choice.value === model.currentValue
            ? { optionDescriptors: descriptors }
            : (existing?.capabilities ?? { optionDescriptors: [] }),
      };
    });
}

interface StructuredAcpError {
  readonly jsonRpcCode?: number;
  readonly dataCode?: string;
  readonly message?: string;
}

function readStructuredError(cause: unknown, depth = 0): StructuredAcpError {
  if (depth > 4 || !Predicate.isObject(cause)) return {};
  const record = cause as Record<string, unknown>;
  const jsonRpcCode = typeof record.code === "number" ? record.code : undefined;
  const data = Predicate.isObject(record.data)
    ? (record.data as Record<string, unknown>)
    : undefined;
  const dataCode =
    typeof data?.code === "string"
      ? data.code
      : typeof record.code === "string"
        ? record.code
        : undefined;
  const message =
    typeof record.errorMessage === "string"
      ? record.errorMessage
      : typeof record.message === "string"
        ? record.message
        : undefined;
  if (jsonRpcCode !== undefined || dataCode !== undefined) {
    return {
      ...(jsonRpcCode !== undefined ? { jsonRpcCode } : {}),
      ...(dataCode !== undefined ? { dataCode } : {}),
      ...(message !== undefined ? { message } : {}),
    };
  }
  if ("cause" in record) {
    const nested = readStructuredError(record.cause, depth + 1);
    return {
      ...nested,
      ...(nested.message === undefined && message !== undefined ? { message } : {}),
    };
  }
  return message !== undefined ? { message } : {};
}

const KIMI_AUTH_DATA_CODES = new Set([
  "provider.auth_error",
  "auth.login_required",
  "auth.token_missing",
  "auth.token_unauthorized",
  "auth.provisioning_required",
]);

const QUOTA_EXHAUSTION_TEXT =
  /\b(?:rate[\s_-]?limit(?:ed)?|quota[\s_-]?(?:exceeded|exhausted)|usage[\s_-]?(?:limit|quota)|too many requests)\b/i;

export function requiresSignIn(cause: unknown): boolean {
  const structured = readStructuredError(cause);
  return (
    structured.jsonRpcCode === -32000 ||
    (structured.dataCode !== undefined && KIMI_AUTH_DATA_CODES.has(structured.dataCode))
  );
}

export function isRateOrApiFailure(cause: unknown): boolean {
  const structured = readStructuredError(cause);
  return (
    structured.dataCode === "provider.rate_limit" || structured.dataCode === "provider.api_error"
  );
}

export function kimiPromptFailure(
  cause: unknown,
  options?: {
    readonly resetAt?: string | undefined;
    readonly hasExhaustedWindow?: boolean | undefined;
  },
) {
  const structured = readStructuredError(cause);
  const isRateLimit = structured.dataCode === "provider.rate_limit";
  const isApiQuotaExhausted =
    structured.dataCode === "provider.api_error" &&
    (options?.hasExhaustedWindow === true ||
      (structured.message !== undefined && QUOTA_EXHAUSTION_TEXT.test(structured.message)));
  if (isRateLimit || isApiQuotaExhausted) {
    return makeProviderFailure({
      class: "usage_limit",
      message: "Kimi Code usage limit reached.",
      ...(options?.resetAt ? { resetAt: options.resetAt } : {}),
    });
  }
  return makeProviderFailure({
    cause,
    class: "provider_error",
    message: requiresSignIn(cause)
      ? KIMI_SIGN_IN_MESSAGE
      : cause instanceof Error
        ? cause.message
        : undefined,
  });
}
