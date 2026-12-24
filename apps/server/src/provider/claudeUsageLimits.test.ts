import { describe, expect, it } from "vite-plus/test";

import {
  claudeRateLimitEventToUpdate,
  claudeUsageResponseToLimits,
  mergeClaudePrepaidCredits,
} from "./claudeUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const noNames = { overageIncluded: undefined } as const;

describe("claudeUsageResponseToLimits", () => {
  it("maps the session, weekly, and model-scoped weekly windows", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 54, resets_at: "2026-07-18T14:39:00Z" },
            seven_day: { utilization: 18.4, resets_at: "2026-07-24T08:59:00+00:00" },
            seven_day_opus: { utilization: 3, resets_at: null },
            ...({
              model_scoped: [
                { display_name: "Fable", utilization: 73, resets_at: "2026-07-24T08:59:00Z" },
                { display_name: "Ghost", utilization: null, resets_at: null },
              ],
            } as object),
            extra_usage: {
              is_enabled: false,
              monthly_limit: null,
              used_credits: null,
              utilization: null,
            },
          },
        },
      }),
    ).toEqual({
      names: { overageIncluded: "Fable" },
      limits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 54,
            windowDurationMins: 300,
            resetsAt: "2026-07-18T14:39:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 18.4,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  it("names the overage-included bucket only from a scoped entry that drew a row", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            ...({
              model_scoped: [
                { display_name: "Ghost", utilization: null, resets_at: null },
                { display_name: "Fable", utilization: 5, resets_at: null },
              ],
            } as object),
          },
        },
      }).names,
    ).toEqual({ overageIncluded: "Fable" });
  });

  it("skips a window the endpoint reports without a utilization", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 250, resets_at: null },
          },
        },
      }).limits.windows,
    ).toEqual([
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
      },
    ]);
  });

  const enterpriseResponse = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      spend: {
        enabled: true,
        used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
        limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        percent: 9,
      },
      extra_usage: {
        is_enabled: true,
        used_credits: 4_631,
        monthly_limit: 50_000,
        utilization: 9.261999999999999,
        currency: "USD",
        decimal_places: 2,
      },
    },
  };
  const monthlyWindow = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: expect.closeTo(9.262, 10),
  };

  it("maps the captured Enterprise budget precisely, preferring spend beside rolling windows", () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual(
      {
        checkedAt,
        windows: [monthlyWindow],
      },
    );
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        five_hour: { utilization: 12, resets_at: null },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: 30_000,
          utilization: 60,
        },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 12,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });

  it("falls back to enabled extra usage amounts or utilization when spend is unusable", () => {
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        spend: {
          ...enterpriseResponse.rate_limits.spend,
          enabled: false,
          used: { amount_minor: 30_000, currency: "USD", exponent: 2 },
        },
        extra_usage: { ...enterpriseResponse.rate_limits.extra_usage, utilization: 9 },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      monthlyWindow,
    ]);
    const utilizationOnly = {
      ...response,
      rate_limits: {
        ...response.rate_limits,
        spend: { enabled: true, used: null, limit: null, percent: 9 },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: null,
          monthly_limit: null,
        },
      },
    };
    expect(
      claudeUsageResponseToLimits({ checkedAt, response: utilizationOnly }).limits.windows,
    ).toEqual([monthlyWindow]);
  });

  it("flags a $0 cap instead of reporting a monthly window", () => {
    const response = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        extra_usage: { is_enabled: true, used_credits: 0, monthly_limit: 0, utilization: null },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits).toEqual({
      checkedAt,
      windows: [],
      zeroSpendCap: true,
    });
  });

  it("omits disabled budgets and refuses invalid money without an enabled fallback", () => {
    const rateLimits = enterpriseResponse.rate_limits;
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...rateLimits,
        spend: { ...rateLimits.spend, enabled: false },
        extra_usage: { ...rateLimits.extra_usage, is_enabled: false },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, currency: "EUR" },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
    response.rate_limits.spend = {
      ...rateLimits.spend,
      limit: { ...rateLimits.spend.limit, amount_minor: 0 },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([]);
  });
});

describe("Claude extra usage credits", () => {
  const fiveHour = { utilization: 100, resets_at: null };
  const extraUsage = {
    is_enabled: true,
    used_credits: 1_250,
    monthly_limit: 5_000,
    utilization: 25,
  };
  const spend = {
    enabled: true,
    used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
    limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
  };
  const read = (rate_limits: object) =>
    claudeUsageResponseToLimits({
      checkedAt,
      response: { rate_limits_available: true, rate_limits },
    }).limits;

  it.each([
    {
      name: "the spend budget before the extra usage amounts",
      rateLimits: { five_hour: fiveHour, spend, extra_usage: extraUsage },
      credits: { hasCredits: true, balance: 453.69, currency: "USD" },
    },
    {
      name: "extra usage amounts in cents when the response names no scale or currency",
      rateLimits: { seven_day: fiveHour, extra_usage: extraUsage },
      credits: { hasCredits: true, balance: 37.5, currency: "USD" },
    },
    {
      name: "extra usage amounts in the scale and currency the response names",
      rateLimits: {
        five_hour: fiveHour,
        extra_usage: { ...extraUsage, currency: "jpy", decimal_places: 0 },
      },
      credits: { hasCredits: true, balance: 3_750, currency: "JPY" },
    },
    {
      name: "an unknown balance from the utilization alone",
      rateLimits: { five_hour: fiveHour, extra_usage: { ...extraUsage, used_credits: null } },
      credits: { hasCredits: true },
    },
    {
      name: "unlimited credits without a monthly cap",
      rateLimits: {
        five_hour: fiveHour,
        extra_usage: { ...extraUsage, monthly_limit: null, utilization: null },
      },
      credits: { hasCredits: true, unlimited: true },
    },
  ])("reads $name", ({ rateLimits, credits }) => {
    expect(read(rateLimits).credits).toEqual(credits);
  });

  it.each([
    { name: "extra usage is off", extra_usage: { ...extraUsage, is_enabled: false } },
    { name: "the cap is $0", extra_usage: { ...extraUsage, monthly_limit: 0 } },
    { name: "the cap is used up", extra_usage: { ...extraUsage, used_credits: 6_000 } },
    {
      name: "only a full utilization is known",
      extra_usage: { ...extraUsage, used_credits: null, utilization: 100 },
    },
  ])("reports none when $name", ({ extra_usage }) => {
    expect(read({ five_hour: fiveHour, extra_usage }).credits).toBeUndefined();
  });

  it("does not repeat an Enterprise budget, which its monthly window already shows", () => {
    const limits = read({ five_hour: null, seven_day: null, spend, extra_usage: extraUsage });
    expect(limits.windows.map(({ id }) => id)).toEqual(["monthly_spend"]);
    expect(limits.credits).toBeUndefined();
    const uncappedEnterprise = read({
      five_hour: null,
      seven_day: null,
      spend: { ...spend, used: spend.limit },
      extra_usage: { ...extraUsage, monthly_limit: null, utilization: null },
    });
    expect(uncappedEnterprise.windows).toEqual([
      { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
    ]);
    expect(uncappedEnterprise.credits).toBeUndefined();
  });

  describe("with a prepaid balance", () => {
    const prepaid = { balance: 20, currency: "USD" };
    const capped = read({ five_hour: fiveHour, extra_usage: extraUsage });
    const uncapped = read({
      five_hour: fiveHour,
      extra_usage: { ...extraUsage, monthly_limit: null, utilization: null },
    });

    it("spends no more than the balance and the monthly cap both allow", () => {
      expect(mergeClaudePrepaidCredits(capped, prepaid, true).credits).toEqual({
        hasCredits: true,
        ...prepaid,
      });
      expect(mergeClaudePrepaidCredits(capped, { ...prepaid, balance: 80 }, true).credits).toEqual({
        hasCredits: true,
        balance: 37.5,
        currency: "USD",
      });
      expect(mergeClaudePrepaidCredits(uncapped, prepaid, true).credits).toEqual({
        hasCredits: true,
        ...prepaid,
      });
      expect(mergeClaudePrepaidCredits(uncapped, undefined, true)).toBe(uncapped);
    });

    it("shows a balance that extra usage settings keep from being spent", () => {
      const blocked = { hasCredits: false, ...prepaid };
      const zeroCap = read({
        five_hour: fiveHour,
        extra_usage: { ...extraUsage, monthly_limit: 0 },
      });
      const usedUp = read({
        five_hour: fiveHour,
        extra_usage: { ...extraUsage, used_credits: 5_000 },
      });
      const off = read({ five_hour: fiveHour });
      expect(mergeClaudePrepaidCredits(off, prepaid, false).credits).toEqual(blocked);
      expect(mergeClaudePrepaidCredits(zeroCap, prepaid, true).credits).toEqual(blocked);
      expect(mergeClaudePrepaidCredits(usedUp, prepaid, true).credits).toEqual(blocked);
    });

    it("drops credits once the confirmed prepaid balance is empty, capped or not", () => {
      const empty = { balance: 0, currency: "USD" };
      expect(mergeClaudePrepaidCredits(uncapped, empty, true)).not.toHaveProperty("credits");
      expect(mergeClaudePrepaidCredits(capped, empty, true)).not.toHaveProperty("credits");
    });
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("scales the 0–1 utilization and epoch-second reset onto the probe's window id", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.85,
          resetsAt: 1_784_000_000,
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 85,
          windowDurationMins: 10080,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
      ],
    });
  });

  it("lands the streamed overage-included bucket on the row the probe named", () => {
    const event = {
      status: "allowed",
      rateLimitType: "seven_day_overage_included" as never,
      utilization: 0.4,
    } as const;
    expect(claudeRateLimitEventToUpdate(event, noNames)).toBeUndefined();
    expect(claudeRateLimitEventToUpdate(event, { overageIncluded: "Fable" })).toEqual({
      windows: [
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Fable",
          usedPercent: 40,
          windowDurationMins: 10080,
        },
      ],
    });
  });
});
