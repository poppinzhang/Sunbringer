import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUsageLimits,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  businessOriginForFamily,
  finite,
  object,
  requestJson,
  successStatus,
  validEnvelope,
  type GlmZcodeFamily,
} from "./credentials.ts";

const epochIso = (ms: unknown) =>
  finite(ms) && ms > 0 && ms <= 8640000000000000
    ? DateTime.formatIso(DateTime.makeUnsafe(ms))
    : undefined;
function windowFor(row: Record<string, unknown>): ServerProviderUsageWindow | undefined {
  if (!finite(row.percentage)) return undefined;
  const resetsAt = epochIso(row.nextResetTime);
  const measurement = {
    usedPercent: clampPercent(row.percentage),
    ...(resetsAt ? { resetsAt } : {}),
  };
  if (row.type === "TOKENS_LIMIT" || row.type === "CREDIT_LIMIT") {
    if (row.unit === 3 && row.number === 5)
      return {
        ...measurement,
        id: "five_hour",
        kind: "session",
        label: "Session",
        windowDurationMins: 300,
      };
    if (row.unit === 6)
      return {
        ...measurement,
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: 10080,
      };
  }
  if (row.type === "TIME_LIMIT" && row.unit === 5 && row.number === 1)
    return { ...measurement, id: "monthly_mcp", kind: "monthly", label: "Monthly tools" };
  return undefined;
}
interface QuotaProbe {
  status: "authenticated" | "unauthenticated" | "unavailable";
  usageLimits: ServerProviderUsageLimits;
  planLabel?: string;
}
export const probeGlmZcodeQuota = Effect.fn("GlmZcode.probeQuota")(function* (input: {
  family: GlmZcodeFamily;
  patOrApiKey: string;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unavailable = (
    reason: "probeFailed" | "unsupported",
    status: QuotaProbe["status"] = "unavailable",
  ): QuotaProbe => ({ status, usageLimits: makeUnavailableUsageLimits({ checkedAt, reason }) });
  const r = yield* requestJson(
    businessOriginForFamily(input.family) + "/api/monitor/usage/quota/limit",
    { authorization: input.patOrApiKey },
  ).pipe(Effect.result);
  if (Result.isFailure(r)) return unavailable("probeFailed");
  const { body, status } = r.success;
  if (status === 401 || status === 403 || body.code === 1000)
    return unavailable("unsupported", "unauthenticated");
  if (/不存在\s*coding plan|没有资格/i.test(String(body.msg ?? body.message ?? "")))
    return unavailable("unsupported");
  const data = object(body.data);
  if (!successStatus(status) || !validEnvelope(body) || !Array.isArray(data.limits))
    return unavailable("probeFailed");
  const windows = data.limits.flatMap((row) => {
    const window = windowFor(object(row));
    return window ? [window] : [];
  });
  const plans: Record<string, string> = {
    lite: "GLM Coding Lite",
    pro: "GLM Coding Pro",
    max: "GLM Coding Max",
  };
  const planLabel = typeof data.level === "string" ? plans[data.level.toLowerCase()] : undefined;
  return {
    status: "authenticated",
    usageLimits: makeUsageLimits({ checkedAt, windows }),
    ...(planLabel ? { planLabel } : {}),
  } satisfies QuotaProbe;
});

interface ResetTokens {
  zcodeJwtToken: string;
  businessToken: string;
}
const resetUrl = "https://zcode.z.ai/api/v1/coding-plan/reset/";
const resetHeaders = (input: ResetTokens) => ({
  authorization: "Bearer " + input.zcodeJwtToken,
  "X-Bigmodel-Authorization": input.businessToken,
  "Bigmodel-Target-Type": "PERSONAL",
});
const timestamp = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(8640000000000000),
);
const creditList = Schema.Array(Schema.Struct({ expire_at: timestamp }));
const history = Schema.NullOr(Schema.Struct({ used_at: timestamp }));
const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    available_five_hour_resets: creditList,
    available_week_resets: creditList,
    latest_five_hour_reset_history: history,
    latest_week_reset_history: history,
    has_unread_history: Schema.Boolean,
  }),
);
export const probeGlmZcodeResetCredits = Effect.fn("GlmZcode.probeResetCredits")(function* (
  input: ResetTokens,
) {
  const r = yield* requestJson(resetUrl + "status", resetHeaders(input)).pipe(Effect.result);
  if (Result.isFailure(r) || !successStatus(r.success.status) || r.success.body.code !== 0)
    return undefined;
  const decoded = decodeStatus(r.success.body.data);
  if (Option.isNone(decoded)) return undefined;
  const data = decoded.value;
  const options = (
    [
      [
        "five_hour",
        "Session reset",
        "Refill the five-hour model limit.",
        data.available_five_hour_resets,
      ],
      ["seven_day", "Weekly reset", "Refill the weekly model limit.", data.available_week_resets],
    ] as const
  ).map(([creditId, label, description, credits]) => {
    const expiresAt = credits.length
      ? epochIso(Math.min(...credits.map((c) => c.expire_at)))
      : undefined;
    return {
      creditId,
      label,
      description,
      availableCount: credits.length,
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
  const first = options
    .filter((o) => o.expiresAt)
    .sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!))[0];
  return {
    availableCount: options[0]!.availableCount + options[1]!.availableCount,
    options,
    ...(first ? { nextCreditId: first.creditId, nextExpiresAt: first.expiresAt } : {}),
  } satisfies NonNullable<ServerProviderUsageLimits["resetCredits"]>;
});

export class GlmZcodeResetError extends Schema.TaggedError<
  GlmZcodeResetError,
  { readonly brand: unique symbol }
>()("GlmZcodeResetError", {
  reason: Schema.Literals(["invalid", "unconfirmed"]),
  cause: Schema.optional(Schema.Defect()),
}) {}
export const consumeGlmZcodeResetCredit = Effect.fn("GlmZcode.consumeResetCredit")(function* (
  input: ResetTokens & { creditId: string; idempotencyKey: string },
) {
  const key = input.idempotencyKey.trim();
  if (!["five_hour", "seven_day"].includes(input.creditId) || !key || key.length > 64)
    return yield* new GlmZcodeResetError({ reason: "invalid" });
  const result = yield* requestJson(resetUrl + "use", resetHeaders(input), {
    idempotency_key: key,
    reset_type: input.creditId === "five_hour" ? "FIVE_HOUR" : "WEEK",
  }).pipe(Effect.mapError((cause) => new GlmZcodeResetError({ reason: "unconfirmed", cause })));
  if (
    !successStatus(result.status) ||
    result.body.code !== 0 ||
    object(result.body.data).used !== true
  )
    return yield* new GlmZcodeResetError({ reason: "unconfirmed" });
  return "reset" as const;
});

export function glmZcodeUsageLimitResetAt(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
) {
  return limits?.windows
    .filter(
      (w) =>
        (w.id === "five_hour" || w.id === "seven_day") &&
        w.usedPercent >= 100 &&
        w.resetsAt &&
        Date.parse(w.resetsAt) > nowMs,
    )
    .sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!))[0]?.resetsAt;
}
const exhaustedCodes = new Set([
  "1304",
  "1308",
  "1310",
  "1313",
  "1316",
  "1317",
  "1318",
  "1319",
  "1320",
  "1321",
  "2056",
  "20097",
  "insufficient_quota",
]);
export function parseGlmZcodeQuotaFailure(input: {
  code?: unknown;
  providerErrorCode?: unknown;
  statusCode?: number | undefined;
  message?: string | undefined;
  cachedLimits?: ServerProviderUsageLimits | undefined;
  nowMs: number;
}) {
  const code = String(input.providerErrorCode ?? input.code ?? "").toLowerCase();
  const exhausted = exhaustedCodes.has(code);
  const kind = exhausted
    ? "quota_exhausted"
    : code === "1309"
      ? "plan_expired"
      : code === "1311"
        ? "plan_access_denied"
        : code === "1113"
          ? "insufficient_balance"
          : code === "1261"
            ? "context_exceeded"
            : input.statusCode === 401 || code === "401"
              ? "auth_failed"
              : "unknown";
  let resetAt: string | undefined;
  if (exhausted) {
    const time = input.message?.match(/\b(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\b/);
    const parsed = time ? Date.parse(time[1] + "T" + time[2] + "+08:00") : NaN;
    const id = code === "1308" ? "five_hour" : code === "1310" ? "seven_day" : undefined;
    const cached = id
      ? input.cachedLimits?.windows.find((w) => w.id === id)?.resetsAt
      : glmZcodeUsageLimitResetAt(input.cachedLimits, input.nowMs);
    resetAt =
      parsed > input.nowMs
        ? epochIso(parsed)
        : cached && Date.parse(cached) > input.nowMs
          ? cached
          : undefined;
  }
  return { kind, isUsageLimit: exhausted, quotaExhausted: exhausted, resetAt };
}
