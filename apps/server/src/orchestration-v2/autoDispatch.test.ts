import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import {
  AUTO_DISPATCH_FOLLOW_UP_PROMPT,
  AUTO_DISPATCH_PROMPT,
  dispatchableTaskGroups,
  formatAutoDispatchRefusals,
  pickAutoDispatchCandidate,
  withAutoDispatchPrompt,
} from "./autoDispatch.ts";

const sent = { version: 1, autoDispatch: true, records: [] } as const;
const agent = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

describe("withAutoDispatchPrompt", () => {
  it.each([
    { name: "a message sent through auto dispatch", text: "Build it", context: sent, asked: true },
    { name: "an ordinary message", text: "Build it", context: undefined, asked: false },
    // Appended text would become the command's argument.
    { name: "a slash command", text: "/review src", context: sent, asked: false },
    { name: "a goal command", text: "/goal ship it", context: sent, asked: false },
  ])("asks the agent to split up only $name", ({ text, context, asked }) => {
    expect(withAutoDispatchPrompt({ role: "user", text, context }, text, false)).toBe(
      asked ? `${text}\n\n${AUTO_DISPATCH_PROMPT}` : text,
    );
  });

  it.each([
    { name: "a message sent through auto dispatch", text: "Fix it", context: sent, asked: true },
    { name: "an ordinary message", text: "Fix it", context: undefined, asked: false },
    { name: "a slash command", text: "/review src", context: sent, asked: false },
  ])(
    "in a thread with earlier subtasks, asks to continue one or start a new one only for $name",
    ({ text, context, asked }) => {
      expect(withAutoDispatchPrompt({ role: "user", text, context }, text, true)).toBe(
        asked ? `${text}\n\n${AUTO_DISPATCH_FOLLOW_UP_PROMPT}` : text,
      );
    },
  );
});

describe("dispatchableTaskGroups", () => {
  const groups = (settings: Parameters<typeof dispatchableTaskGroups>[0]) =>
    dispatchableTaskGroups(settings).groups.map(({ group }) => group);
  const autoDispatch = {
    ...DEFAULT_SERVER_SETTINGS.autoDispatch,
    writing: [agent],
    coding: [agent],
  };

  it("lists the groups that have a model, in display order, then the catch-all", () => {
    expect(groups({ autoDispatchEnabled: true, autoDispatch })).toEqual([
      "coding",
      "writing",
      "other",
    ]);
  });

  it("lists only the catch-all while auto dispatch is off", () => {
    expect(dispatchableTaskGroups({ autoDispatchEnabled: false, autoDispatch })).toMatchObject({
      autoDispatch: false,
      groups: [{ group: "other" }],
    });
  });
});

describe("pickAutoDispatchCandidate", () => {
  const now = Date.parse("2026-09-03T12:00:00.000Z");
  const first = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const second = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
    options: [{ id: "effort", value: "medium" }],
  };
  const third = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-carbon",
    options: [{ id: "thinking", value: "low" }],
  };
  const providerWithUsage = (
    instanceId: ProviderInstanceId,
    driver: string,
    usedPercent: number | undefined,
  ): ServerProvider => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(usedPercent === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: "2026-09-03T11:00:00.000Z",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "Session",
                usedPercent,
                resetsAt: "2026-09-03T14:00:00.000Z",
              },
            ],
          },
        }),
  });

  const pick = (
    providers: ReadonlyMap<ProviderInstanceId, ServerProvider>,
    candidates: ReadonlyArray<typeof first>,
    minRemainingPercent: number,
    allowCredits?: boolean,
  ) =>
    pickAutoDispatchCandidate({
      candidates,
      minRemainingPercent,
      ...(allowCredits === undefined ? {} : { allowCredits }),
      now,
      checkCandidate: (candidate) =>
        Effect.succeed({
          resolved: candidate,
          provider: providers.get(candidate.instanceId)!,
          model: candidate.model,
        }),
    });

  it.effect(
    "skips below-threshold candidates and preserves ordered remaining candidates with options",
    () =>
      Effect.gen(function* () {
        const providers = new Map([
          [first.instanceId, providerWithUsage(first.instanceId, "codex", 96)],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", 95)],
          [third.instanceId, providerWithUsage(third.instanceId, "antigravity", 10)],
        ]);
        const result = yield* pick(providers, [first, second, third], 5);
        expect(result.selected).toEqual({
          resolved: second,
          fallback: { remaining: [third], minRemainingPercent: 5 },
        });
        expect(result.refusals).toEqual([
          {
            candidate: first,
            code: "provider_unavailable",
            message: "Session usage limit has 4% remaining (minimum 5%).",
          },
        ]);
      }),
  );

  it.effect(
    "never selects a below-threshold candidate as last resort and reports per-candidate reasons",
    () =>
      Effect.gen(function* () {
        const providers = new Map([
          [first.instanceId, providerWithUsage(first.instanceId, "codex", 96)],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", 100)],
        ]);
        const result = yield* pick(providers, [first, second], 5);
        expect(result.selected).toBeUndefined();
        expect(formatAutoDispatchRefusals("coding", result.refusals)).toBe(
          "Auto dispatch has no agent that can run a coding task. codex/gpt-5.4: Session usage limit has 4% remaining (minimum 5%). claudeAgent/claude-sonnet-4-6: Session usage limit is exhausted (100% used).",
        );
      }),
  );

  it.effect(
    "rejects all candidates at 100% when threshold is 0, while allowing 99.9% or unknown usage",
    () =>
      Effect.gen(function* () {
        const allSpent = new Map([
          [first.instanceId, providerWithUsage(first.instanceId, "codex", 100)],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", 100)],
        ]);
        const refused = yield* pick(allSpent, [first, second], 0);
        expect(refused.selected).toBeUndefined();
        expect(refused.refusals.map((entry) => entry.message)).toEqual([
          "Session usage limit is exhausted (100% used).",
          "Session usage limit is exhausted (100% used).",
        ]);

        const almostSpent = new Map([
          [first.instanceId, providerWithUsage(first.instanceId, "codex", 99.9)],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", undefined)],
        ]);
        expect((yield* pick(almostSpent, [first, second], 0)).selected).toEqual({
          resolved: first,
          fallback: { remaining: [second], minRemainingPercent: 0 },
        });

        const unknownUsage = new Map([
          [first.instanceId, providerWithUsage(first.instanceId, "codex", 100)],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", undefined)],
        ]);
        expect((yield* pick(unknownUsage, [first, second], 5)).selected).toEqual({
          resolved: second,
          fallback: { remaining: [], minRemainingPercent: 5 },
        });
      }),
  );

  it.effect.each([
    { name: "a balance", credits: { hasCredits: true, balance: 12.5 }, spendable: true },
    { name: "an unknown balance", credits: { hasCredits: true }, spendable: true },
    { name: "unlimited credits", credits: { hasCredits: true, unlimited: true }, spendable: true },
    {
      name: "a balance it may not spend",
      credits: { hasCredits: false, balance: 12.5 },
      spendable: false,
    },
    { name: "an empty balance", credits: { hasCredits: true, balance: 0 }, spendable: false },
    { name: "no credits", credits: undefined, spendable: false },
  ])("runs a spent agent with $name only as the setting allows", ({ credits, spendable }) =>
    Effect.gen(function* () {
      for (const usedPercent of [96, 100]) {
        const spent = providerWithUsage(first.instanceId, "codex", usedPercent);
        const providers = new Map([
          [
            first.instanceId,
            { ...spent, usageLimits: { ...spent.usageLimits!, ...(credits ? { credits } : {}) } },
          ],
          [second.instanceId, providerWithUsage(second.instanceId, "claudeAgent", 10)],
        ]);
        expect((yield* pick(providers, [first, second], 5, false)).selected).toEqual({
          resolved: second,
          fallback: { remaining: [], minRemainingPercent: 5 },
        });
        expect((yield* pick(providers, [first, second], 5, true)).selected).toEqual({
          resolved: spendable ? first : second,
          fallback: {
            remaining: spendable ? [second] : [],
            minRemainingPercent: 5,
            allowCredits: true,
          },
        });
      }
    }),
  );
});
