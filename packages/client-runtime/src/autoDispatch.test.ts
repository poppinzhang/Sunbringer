import {
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  activeAutoDispatchAgent,
  autoDispatchAgentsForThread,
  autoDispatchedPendingAgent,
  autoDispatchedThreadAgent,
  moveAutoDispatchAgent,
  setAutoDispatchAgent,
  withAutoDispatch,
} from "./autoDispatch.ts";

const minute = (count: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, count));
const at = minute(0);
const threadId = ThreadId.make("thread");
const gemini: ModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
  options: [{ id: "effort", value: "high" }],
};
const geminiPro: ModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity_pro"),
  model: "gemini-4-neon",
};
const codex: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };

type Message = OrchestrationV2ConversationMessage;
type Run = OrchestrationV2Run;
type UserItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type Sent = {
  readonly message: Message;
  readonly run: Run;
  readonly inputIntent: UserItem["inputIntent"];
  /** What the loaded thread leaves out: the run and its item, or the item alone. */
  readonly unloaded?: "run" | "item";
};

function sent(
  id: string,
  message: Partial<Message> = {},
  run: Partial<Run> = {},
  rest: Partial<Pick<Sent, "inputIntent" | "unloaded">> = {},
): Sent {
  const runId = RunId.make(`run-${id}`);
  const modelSelection = run.modelSelection ?? gemini;
  return {
    message: {
      id: MessageId.make(id),
      threadId,
      runId,
      nodeId: null,
      role: "user",
      text: "Do it",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: at,
      updatedAt: at,
      ...message,
    },
    run: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(id),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      checkpointId: null,
      contextHandoffId: null,
      ...run,
    },
    inputIntent: "turn_start",
    ...rest,
  };
}

const flag = { context: { version: 1, records: [], autoDispatch: true } } as const;
const dispatched = sent("dispatched", flag);
const wake = sent("wake", { createdBy: "agent", creationSource: "server" });
const loadedWhole = { hasMoreHistory: false };

/** The history's agent. `history` is in send order; its nth item has ordinal n * 100. */
function threadAgent(
  history: ReadonlyArray<Sent>,
  loaded: Parameters<typeof autoDispatchedThreadAgent>[1] = loadedWhole,
  latestUserAuthoredMessageAt?: string,
): ModelSelection | null {
  const entries = history.map((entry, index) => ({
    ...entry,
    message: { ...entry.message, createdAt: minute(index), updatedAt: minute(index) },
    ordinal: index * 100,
  }));
  return autoDispatchedThreadAgent(
    {
      messages: entries.map((entry) => entry.message),
      runs: entries.flatMap(({ message, run, unloaded }) =>
        unloaded === "run" || run.id !== message.runId ? [] : [run],
      ),
      turnItems: entries.flatMap(({ message, inputIntent, unloaded, ordinal }) =>
        unloaded === undefined
          ? [
              {
                id: TurnItemId.make(`item-${message.id}`),
                threadId,
                runId: message.runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "completed",
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                type: "user_message",
                messageId: message.id,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                inputIntent,
                text: message.text,
                attachments: [],
              } satisfies UserItem,
            ]
          : [],
      ),
    },
    loaded,
    latestUserAuthoredMessageAt,
  );
}

/** Whether the composer shows and sends auto dispatch, resolved as the composers do. */
function autoDispatches(input: {
  readonly history: ReadonlyArray<Sent>;
  readonly pick?: ModelSelection | null;
  readonly shown?: ModelSelection;
  readonly enabled?: boolean;
  readonly orchestrator?: ReadonlyArray<ModelSelection>;
}): boolean {
  const { history, pick, shown = gemini, enabled = true, orchestrator = [gemini] } = input;
  const agent = threadAgent(history);
  const agents = autoDispatchAgentsForThread(
    {
      autoDispatchEnabled: enabled,
      autoDispatch: { ...DEFAULT_SERVER_SETTINGS.autoDispatch, orchestrator },
    },
    agent,
  );
  return activeAutoDispatchAgent(pick, agent, agents, shown) !== null;
}

describe("before any pick in this app session", () => {
  it("follows the last message the user sent", () => {
    expect(autoDispatches({ history: [sent("plain"), dispatched] })).toBe(true);
    expect(autoDispatches({ history: [dispatched, sent("plain")] })).toBe(false);
    expect(autoDispatches({ history: [dispatched, sent("m", { creationSource: "mobile" })] })).toBe(
      false,
    );
    expect(autoDispatches({ history: [dispatched, sent("m", { text: "/goal ship it" })] })).toBe(
      false,
    );
    expect(autoDispatches({ history: [] })).toBe(false);
  });

  it.each<[string, Sent]>([
    ["a subagent result", wake],
    ["another agent's message", sent("a", { createdBy: "agent", creationSource: "mcp" })],
    ["a message an agent sent from the web", sent("a", { createdBy: "agent" })],
    ["a provider wake", sent("a", { createdBy: "agent", creationSource: "provider" })],
    ["a server continuation", sent("a", { creationSource: "server" })],
    ["a scheduled task", sent("a", { scheduledTaskId: ScheduledTaskId.make("task") })],
    ["a question answer", sent("async-answer:request")],
    ["an automatic compaction", sent("a", { text: "/compact", idleCompaction: "onReturn" })],
    ["a goal button", sent("a", { text: "/goal resume" })],
    ["Resume", sent("a", {}, { manualContinuationOfRunId: dispatched.run.id })],
    ["a rewound message", sent("a", {}, { status: "rolled_back" })],
    [
      "a message removed from the queue",
      sent("a", {}, { status: "cancelled", startedAt: null }, { inputIntent: "queued_turn" }),
    ],
    // What a reload leaves of a rewound or removed message: at most its text, without a run.
    ["a message whose run the server left out", sent("a", {}, {}, { unloaded: "run" })],
  ])("stays on after %s", (_, later) => {
    expect(autoDispatches({ history: [dispatched, later] })).toBe(true);
    expect(autoDispatches({ history: [dispatched, later, wake] })).toBe(true);
  });

  it("stays on when a restart cancelled the thread during worktree setup", () => {
    const setup = sent("setup", flag, { status: "cancelled", startedAt: null });
    expect(autoDispatches({ history: [setup] })).toBe(true);
  });

  it("keeps an agent that left the orchestrator list, with its own options", () => {
    expect(autoDispatches({ history: [dispatched], orchestrator: [geminiPro] })).toBe(true);
    expect(autoDispatches({ history: [dispatched], orchestrator: [] })).toBe(true);
    const settings = {
      autoDispatchEnabled: true,
      autoDispatch: { ...DEFAULT_SERVER_SETTINGS.autoDispatch, orchestrator: [geminiPro] },
    };
    // The picker lists it beside the others, so its row can show as picked.
    expect(autoDispatchAgentsForThread(settings, gemini)).toEqual([geminiPro, gemini]);
    expect(autoDispatchAgentsForThread(settings, geminiPro)).toEqual([geminiPro]);
  });

  it("counts a stopped message and one still in the queue", () => {
    const stopped = sent("stopped", {}, { status: "cancelled" });
    const queued = sent("queued", {}, { status: "queued", startedAt: null });
    expect(autoDispatches({ history: [dispatched, stopped] })).toBe(false);
    expect(autoDispatches({ history: [dispatched, queued] })).toBe(false);
  });

  it("goes by when a steer was sent, not by its run", () => {
    const steer = sent("steer", { runId: dispatched.run.id }, {}, { inputIntent: "steer" });
    const queued = sent("queued", flag, { status: "queued", startedAt: null });
    expect(threadAgent([dispatched, steer])).toBeNull();
    expect(threadAgent([dispatched, queued, steer])).toBeNull();
    const plain = sent("plain");
    const dispatchedSteer = sent("steer", { ...flag, runId: plain.run.id });
    expect(threadAgent([plain, dispatchedSteer])).toEqual(gemini);
  });

  it("counts a message sent into a resumed run", () => {
    const resume = sent("resume", {}, { manualContinuationOfRunId: dispatched.run.id });
    const steer = sent("steer", { runId: resume.run.id }, {}, { inputIntent: "steer" });
    expect(threadAgent([dispatched, resume, steer])).toBeNull();
  });

  it("trusts a partly loaded thread only while no later message of the user can be missing", () => {
    const top = { seamItemId: "seam", ordinal: 150 };
    const gap = { ...top, afterOrdinal: 0, cursor: "cursor" };
    const older = { hasMoreHistory: true, topSeam: { ...top, ordinal: 0 } };
    expect(threadAgent([dispatched, wake], older)).toEqual(gemini);

    const unloadedItem = { ...dispatched, unloaded: "item" } as const;
    const sentAt = (count: number) => DateTime.formatIso(minute(count));
    for (const [history, loaded] of [
      [[dispatched, wake], { hasMoreHistory: false, gaps: [gap] }],
      [[dispatched, wake], { hasMoreHistory: true, topSeam: top }],
      [[unloadedItem, wake], older],
    ] as const) {
      expect(threadAgent(history, loaded)).toBeNull();
      expect(threadAgent(history, loaded, sentAt(1))).toBeNull();
      expect(threadAgent(history, loaded, sentAt(0))).toEqual(gemini);
    }
  });

  it("is off once the thread shows a model its message did not run on", () => {
    const orchestrator = [gemini, geminiPro, codex];
    expect(autoDispatches({ history: [dispatched], shown: codex, orchestrator })).toBe(false);
    expect(autoDispatches({ history: [dispatched], shown: geminiPro, orchestrator })).toBe(false);
  });

  it("is off while auto dispatch is turned off", () => {
    expect(autoDispatches({ history: [dispatched], enabled: false })).toBe(false);
  });
});

describe("after a pick", () => {
  it("stays off when the user left auto dispatch, whatever the history says", () => {
    expect(autoDispatches({ history: [dispatched], pick: null })).toBe(false);
  });

  it("follows a pick from the Sunbringer tab while that agent is listed and shown", () => {
    const orchestrator = [codex];
    expect(autoDispatches({ history: [], pick: codex, shown: codex, orchestrator })).toBe(true);
    expect(autoDispatches({ history: [], pick: codex, shown: gemini, orchestrator })).toBe(false);
    expect(autoDispatches({ history: [], pick: gemini, orchestrator })).toBe(false);
  });
});

describe("while the user's messages are still on their way", () => {
  const plain = { text: "Do it", modelSelection: codex };
  const flagged = { text: "Do it", modelSelection: gemini, ...flag };

  it("follows the last prompt sent, and leaves the thread to decide without one", () => {
    expect(autoDispatchedPendingAgent([plain, flagged])).toEqual(gemini);
    expect(autoDispatchedPendingAgent([flagged, plain])).toBeNull();
    expect(autoDispatchedPendingAgent([flagged, { text: "/goal clear" }])).toEqual(gemini);
    expect(autoDispatchedPendingAgent([{ text: "/goal clear" }])).toBeUndefined();
    expect(autoDispatchedPendingAgent([])).toBeUndefined();
  });
});

describe("editing a group", () => {
  it("replaces an agent in place, adds one at the end, and stops at a full group", () => {
    expect(setAutoDispatchAgent([gemini, codex], 0, geminiPro)).toEqual([geminiPro, codex]);
    expect(setAutoDispatchAgent([gemini], null, codex)).toEqual([gemini, codex]);
    // Another client removed the agent whose picker is open.
    expect(setAutoDispatchAgent([gemini], 1, codex)).toEqual([gemini, codex]);
    const full = [gemini, geminiPro, codex];
    expect(setAutoDispatchAgent(full, null, { ...codex, model: "gpt-5.4" })).toBe(full);
  });

  it("moves an agent one place", () => {
    expect(moveAutoDispatchAgent([gemini, geminiPro, codex], 0, 1)).toEqual([
      geminiPro,
      gemini,
      codex,
    ]);
    expect(moveAutoDispatchAgent([gemini, geminiPro, codex], 2, -1)).toEqual([
      gemini,
      codex,
      geminiPro,
    ]);
  });
});

describe("withAutoDispatch", () => {
  it("keeps the message's own context beside the flag", () => {
    const context = { version: 1, records: [] } as const;
    expect(withAutoDispatch(undefined, true)).toEqual({ ...context, autoDispatch: true });
    expect(withAutoDispatch(context, false)).toBe(context);
    expect(withAutoDispatch(undefined, false)).toBeUndefined();
  });
});
