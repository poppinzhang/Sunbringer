import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  PROJECT_MEMORY_FIRST_MESSAGE_PROMPT,
  hasEarlierMemoryPrompt,
  withProjectMemoryPrompt,
} from "./projectMemoryPrompt.ts";

const rootThreadId = ThreadId.make("thread-root");
const baseThread = {
  forkedFrom: null,
  delegatedFrom: undefined,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId,
  },
} as const;

const baseMessage = {
  role: "user" as const,
  text: "Fix the race in saving notes",
  attachments: [],
};

it.each([
  { leading: "/init", delivered: true },
  { leading: "/compact", delivered: true },
  { leading: "Failed before delivery", delivered: false },
])(
  "defers the reminder until the first delivered prompt after $leading",
  ({ leading, delivered }) => {
    const runs = [1, 2, 3].map((ordinal) => ({
      id: RunId.make(`run-${ordinal}`),
      ordinal,
      userMessageId: MessageId.make(`message-${ordinal}`),
    }));
    const messages = runs.map((run) => ({
      ...baseMessage,
      id: run.userMessageId,
      text: run.ordinal === 1 ? leading : baseMessage.text,
    }));
    const deliveredIds = new Set(delivered ? [runs[0]!.id] : []);
    const prompt = (ordinal: number, omittedCompletedRuns = false) => {
      const message = messages[ordinal - 1]!;
      return withProjectMemoryPrompt({
        enabled: true,
        opensThread: !hasEarlierMemoryPrompt(
          { runs, messages, omittedCompletedRuns },
          ordinal,
          () => deliveredIds,
        ),
        thread: baseThread,
        message,
        text: message.text,
      });
    };
    assert.include(prompt(2), PROJECT_MEMORY_FIRST_MESSAGE_PROMPT);
    assert.strictEqual(prompt(2, true), baseMessage.text);
    deliveredIds.add(runs[1]!.id);
    assert.strictEqual(prompt(3), baseMessage.text);
  },
);

it("prepends project memory guidance before the first user message when enabled on a new top-level thread", () => {
  const result = withProjectMemoryPrompt({
    enabled: true,
    opensThread: true,
    thread: baseThread,
    message: baseMessage,
    text: baseMessage.text,
  });

  assert.strictEqual(result, `${PROJECT_MEMORY_FIRST_MESSAGE_PROMPT}\n\n${baseMessage.text}`);
  assert.isBelow(
    result.indexOf("sunbringer_project_memory_read"),
    result.indexOf(baseMessage.text),
  );
});

it.each([
  {
    name: "disabled",
    input: {
      enabled: false,
      opensThread: true,
      thread: baseThread,
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "subsequent turn (opensThread is false)",
    input: {
      enabled: true,
      opensThread: false,
      thread: baseThread,
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "forked thread",
    input: {
      enabled: true,
      opensThread: true,
      thread: {
        ...baseThread,
        forkedFrom: { type: "run" as const, threadId: rootThreadId, runId: RunId.make("run-1") },
      },
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "delegated child thread",
    input: {
      enabled: true,
      opensThread: true,
      thread: {
        ...baseThread,
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-1"),
          threadId: rootThreadId,
          title: "Parent thread",
        },
      },
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "subagent lineage thread",
    input: {
      enabled: true,
      opensThread: true,
      thread: {
        ...baseThread,
        lineage: {
          parentThreadId: rootThreadId,
          relationshipToParent: "subagent" as const,
          rootThreadId,
        },
      },
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "side chat thread",
    input: {
      enabled: true,
      opensThread: true,
      thread: {
        ...baseThread,
        lineage: {
          ...baseThread.lineage,
          sideChat: true,
        },
      },
      message: baseMessage,
      text: baseMessage.text,
    },
  },
  {
    name: "slash command message",
    input: {
      enabled: true,
      opensThread: true,
      thread: baseThread,
      message: { role: "user" as const, text: "/init", attachments: [] },
      text: "/init",
    },
  },
  {
    name: "provider command message",
    input: {
      enabled: true,
      opensThread: true,
      thread: baseThread,
      message: { role: "user" as const, text: "/compact", attachments: [] },
      text: "/compact",
    },
  },
])("leaves prompt unchanged for $name", ({ input }) => {
  assert.strictEqual(withProjectMemoryPrompt(input), input.text);
});
