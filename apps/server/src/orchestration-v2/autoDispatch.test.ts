import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  AUTO_DISPATCH_FOLLOW_UP_PROMPT,
  AUTO_DISPATCH_PROMPT,
  dispatchableTaskGroups,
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
