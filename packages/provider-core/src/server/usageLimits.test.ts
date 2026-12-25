import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("leaves an unsupported account and an empty update alone", () => {
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(
      applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update: { windows: [session] } }),
    ).toBe(unsupported);
    expect(
      applyUsageLimitsUpdate({ previous: published, checkedAt, update: { windows: [] } }),
    ).toBe(published);
  });

  it("marks a first sparse update as unavailable", () => {
    expect(
      applyUsageLimitsUpdate({ previous: undefined, checkedAt, update: { windows: [weekly] } }),
    ).toEqual({ checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" } });
  });

  it("preserves reset credits and a $0 cap when a streamed window update changes usage", () => {
    const resetCredits = { availableCount: 2, nextExpiresAt: "2026-10-01T00:00:00.000Z" };
    const next = applyUsageLimitsUpdate({
      previous: { ...published, resetCredits, zeroSpendCap: true },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });

    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
      resetCredits,
      zeroSpendCap: true,
    });
  });
});

describe("streamed credits", () => {
  const credits = { hasCredits: true, balance: 20, currency: "USD" };
  const funded = { ...published, credits };
  const later = "2026-09-03T12:00:05.000Z";
  const latest = "2026-09-03T12:00:10.000Z";

  it("replaces, keeps or clears the balance without touching the windows", () => {
    const apply = (update: Parameters<typeof applyUsageLimitsUpdate>[0]["update"]) =>
      applyUsageLimitsUpdate({ previous: funded, checkedAt: later, update });

    const spent = { hasCredits: true, balance: 19.5, currency: "USD" };
    expect(apply({ windows: [], credits: spent })).toEqual({
      ...published,
      checkedAt: later,
      credits: spent,
    });
    expect(apply({ windows: [{ ...session, usedPercent: 55 }] })?.credits).toEqual(credits);
    expect(apply({ windows: [], credits: { ...credits } })).toBe(funded);

    const cleared = apply({ windows: [], credits: null });
    expect(cleared).toEqual({ ...published, checkedAt: later });
    expect(
      applyUsageLimitsUpdate({
        previous: cleared,
        checkedAt: latest,
        update: { windows: [], credits: null },
      }),
    ).toBe(cleared);
  });

  it("outlive a probe that started before them, and yield to one that started after", () => {
    const start = { ...funded, windows: [session, weekly] };
    const live = applyUsageLimitsUpdate({
      previous: start,
      checkedAt: later,
      update: { windows: [], credits: null },
    })!;
    const probe = (probedAt: string) => ({
      ...funded,
      checkedAt: probedAt,
      windows: [{ ...session, usedPercent: 60 }, weekly],
    });
    const overlapped = resolveUsageLimitsAfterProbe({
      published: live,
      probed: probe("2026-09-03T12:00:02.000Z"),
    });
    expect(overlapped).not.toHaveProperty("credits");
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: probe(latest) })).toEqual(
      probe(latest),
    );
  });

  it("take the probe's balance when only a window moved during it", () => {
    const live = applyUsageLimitsUpdate({
      previous: { ...funded, windows: [session, weekly] },
      checkedAt: later,
      update: { windows: [{ ...session, usedPercent: 55 }] },
    })!;
    const topUp = { hasCredits: true, balance: 100, currency: "USD" };
    const resolved = resolveUsageLimitsAfterProbe({
      published: live,
      probed: {
        checkedAt: "2026-09-03T12:00:02.000Z",
        windows: [{ ...session, usedPercent: 41 }, weekly],
        credits: topUp,
      },
    });
    expect(resolved?.credits).toEqual(topUp);
    expect(resolved?.windows[0]?.usedPercent).toBe(55);
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    const otherAccount = { ...failed, credentialFingerprint: "new-account" };
    expect(
      resolveUsageLimitsAfterProbe({
        published: { ...published, credentialFingerprint: "old-account" },
        probed: otherAccount,
      }),
    ).toBe(otherAccount);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
