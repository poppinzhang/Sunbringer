import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderResetCredits,
  ServerProviderUsageCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const isNatural = Schema.is(Schema.Natural);
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: claudeScopedWindowId(displayName),
    kind: "weekly",
    label: displayName,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

type ClaudeRateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>;

/** The enabled spend budget, when its two amounts share a currency and scale and so can be compared. */
function readSpendBudget(rateLimits: ClaudeRateLimits) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  const currency = spend?.limit.currency.trim().toUpperCase();
  return spend?.enabled &&
    currency &&
    spend.used.currency.trim().toUpperCase() === currency &&
    spend.used.exponent === spend.limit.exponent
    ? { ...spend, currency }
    : undefined;
}

function readSpendPercent(rateLimits: ClaudeRateLimits) {
  const spend = readSpendBudget(rateLimits);
  // spend.percent is rounded, so divide the amounts instead.
  if (spend) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/** What is left of the monthly extra usage cap, in major currency units. */
function readExtraUsageRemaining(rateLimits: ClaudeRateLimits) {
  const spend = readSpendBudget(rateLimits);
  if (spend) {
    const left = Math.max(0, spend.limit.amount_minor - spend.used.amount_minor);
    return { balance: left / 10 ** spend.limit.exponent, currency: spend.currency };
  }
  const extra = rateLimits.extra_usage;
  const used = extra?.used_credits;
  const limit = extra?.monthly_limit;
  if (!extra || percentFromAmounts(used, limit) === undefined) return undefined;
  // The CLI reports the scale before the SDK typings we pin describe it.
  const { decimal_places } = extra as { readonly decimal_places?: unknown };
  const exponent = isNatural(decimal_places) ? decimal_places : 2;
  return {
    balance: Math.max(0, limit! - used!) / 10 ** exponent,
    currency: extra.currency?.trim().toUpperCase() || "USD",
  };
}

/**
 * Extra usage pays for work past the rolling windows. An account without those windows spends its
 * budget from the start, and its `monthly_spend` window already shows that.
 */
function readExtraUsageCredits(
  rateLimits: ClaudeRateLimits,
  hasRollingWindows: boolean,
  hasMonthlySpend: boolean,
): ServerProviderUsageCredits | undefined {
  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true || extra.monthly_limit === 0) return undefined;
  if (!hasRollingWindows && hasMonthlySpend) return undefined;
  if (extra.monthly_limit === null) {
    return extra.utilization == null || extra.utilization < 100
      ? { hasCredits: true, unlimited: true }
      : undefined;
  }
  if (!hasRollingWindows) return undefined;
  const remaining = readExtraUsageRemaining(rateLimits);
  if (remaining) return remaining.balance > 0 ? { hasCredits: true, ...remaining } : undefined;
  return extra.utilization != null && extra.utilization < 100 ? { hasCredits: true } : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  const type: string | undefined = info.rateLimitType;
  if (!type || typeof info.utilization !== "number") {
    return undefined;
  }
  const usedPercent = info.utilization * 100;
  const resetsAt = isoFromEpochSeconds(info.resetsAt);
  if (type in WINDOWS) {
    return { windows: [makeWindow(type, usedPercent, resetsAt)] };
  }
  if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
    return { windows: [scopedWindow(names.overageIncluded, usedPercent, resetsAt)] };
  }
  return undefined;
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    windows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  const credits = readExtraUsageCredits(
    response.rate_limits,
    windows.some(({ id }) => id === "five_hour" || id === "seven_day"),
    spendPercent !== undefined,
  );
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(credits ? { credits } : {}),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
    },
    names: { overageIncluded },
  };
}

export interface ClaudePrepaidCredits {
  readonly balance: number;
  readonly currency: string;
}

export interface ClaudeAccountCredits {
  readonly resetCredits: ServerProviderResetCredits | undefined;
  readonly prepaidCredits: ClaudePrepaidCredits | undefined;
}

/**
 * Combines the prepaid balance with what the usage response says may be spent. `extraUsageEnabled`
 * is undefined when that response did not say.
 */
export function mergeClaudePrepaidCredits(
  limits: ServerProviderUsageLimits,
  prepaid: ClaudePrepaidCredits | undefined,
  extraUsageEnabled: boolean | undefined,
): ServerProviderUsageLimits {
  if (!prepaid) return limits;
  if (prepaid.balance <= 0) {
    // Confirmed zero prepaid balance leaves nothing to spend past plan windows, capped or not.
    const { credits: _spent, ...rest } = limits;
    return rest;
  }
  const capReached = limits.windows.some(
    ({ id, usedPercent }) => id === "monthly_spend" && usedPercent >= 100,
  );
  if (extraUsageEnabled === false || limits.zeroSpendCap || capReached) {
    return { ...limits, credits: { hasCredits: false, ...prepaid } };
  }
  const headroom = limits.credits;
  const balance =
    headroom?.balance !== undefined && headroom.currency === prepaid.currency
      ? Math.min(prepaid.balance, headroom.balance)
      : prepaid.balance;
  return {
    ...limits,
    credits: { hasCredits: balance > 0, balance, currency: prepaid.currency },
  };
}

/** Adds what the account's own endpoints say about credits to the limits from a usage response. */
export function withClaudeAccountCredits(
  limits: ServerProviderUsageLimits,
  account: ClaudeAccountCredits | undefined,
  response: Pick<SDKControlGetUsageResponse, "rate_limits"> | undefined,
): ServerProviderUsageLimits {
  if (!account) return limits;
  const merged = mergeClaudePrepaidCredits(
    limits,
    account.prepaidCredits,
    response?.rate_limits?.extra_usage?.is_enabled,
  );
  return account.resetCredits ? { ...merged, resetCredits: account.resetCredits } : merged;
}

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  return Ref.set(namesRef, names).pipe(Effect.as(limits));
};
