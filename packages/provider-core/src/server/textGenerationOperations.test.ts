import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";
import { buildProjectMemoryEntryPrompt } from "./textGenerationPrompts.ts";
import { assert, describe, expect, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("generateProjectMemoryEntry", () => {
  it("builds a prompt with postmortem rules, previous entry refinement, and no invented links", () => {
    const { prompt } = buildProjectMemoryEntryPrompt({
      projectTitle: "Sunbringer",
      threadTitle: "Fix project memory",
      conversation: "USER: Fix the race condition.\nASSISTANT: Serialized writes.",
      userTurnCount: 3,
      previousEntry: {
        title: "Initial memory setup",
        task: "Added Memory.md writer.",
        problem: "Memory writes were uncoordinated.",
        solution: "Added atomic file writes.",
        postmortem: {
          introducedBy: "Concurrent turns wrote without a semaphore.",
          resolvedBy: "Serialized writes per project.",
        },
      },
    });

    expect(prompt).toContain("primary language of the conversation");
    expect(prompt).toContain("userTurnCount > 1");
    expect(prompt).toContain("Thread links are added automatically by Sunbringer");
    expect(prompt).toContain("Project: Sunbringer");
    expect(prompt).toContain("Thread title: Fix project memory");
    expect(prompt).toContain("User turns: 3");
    expect(prompt).toContain("BEGIN PREVIOUS MEMORY ENTRY");
    expect(prompt).toContain(
      "Postmortem introducedBy: Concurrent turns wrote without a semaphore.",
    );
    expect(prompt).toContain("BEGIN CONVERSATION TRANSCRIPT");
  });

  it.effect(
    "preserves both postmortem fields for corrections and normalizes blank or absent postmortems to null",
    () =>
      Effect.gen(function* () {
        const replies = [
          JSON.stringify({
            skip: false,
            title: "  Fix cache eviction  ",
            task: "  Fixed LRU eviction bug  ",
            problem: "  Stale entries remained after reset.  ",
            solution: "  Cleared the map in cache.ts.  ",
            postmortem: { introducedBy: "   ", resolvedBy: "\t\n" },
          }),
          JSON.stringify({
            skip: false,
            title: "  Retry auth refresh  ",
            task: "  Hardened token refresh  ",
            problem: "  Expired token failed parallel calls.  ",
            solution: "  Deduplicated refresh in auth.ts.  ",
            postmortem: {
              introducedBy: "  Each request refreshed independently.  ",
              resolvedBy: "  Share one in-flight promise.  ",
            },
          }),
          JSON.stringify({
            skip: false,
            title: "Export reports",
            task: "Add CSV exports.",
            problem: "Reports were only available in the app.",
            solution: "Added a download action.",
            postmortem: null,
          }),
        ];
        let index = 0;
        const operations: Array<string> = [];
        const textGeneration = fromRunner("Stub", (request) => {
          operations.push(request.operation);
          const reply = replies[index++]!;
          return decodeJsonReply(request, "Stub", reply);
        });

        const baseInput = {
          cwd: "/tmp/project",
          projectTitle: "Sunbringer",
          threadTitle: "Cache fix",
          conversation: "USER: fix it\nASSISTANT: done",
          userTurnCount: 1,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" },
        };

        const first = yield* textGeneration.generateProjectMemoryEntry(baseInput);
        assert.deepStrictEqual(first, {
          skip: false,
          title: "Fix cache eviction",
          task: "Fixed LRU eviction bug",
          problem: "Stale entries remained after reset.",
          solution: "Cleared the map in cache.ts.",
          postmortem: null,
        });

        const second = yield* textGeneration.generateProjectMemoryEntry({
          ...baseInput,
          threadTitle: "Retry auth refresh",
          conversation:
            "USER: Add token refresh.\nASSISTANT: Added it.\nUSER: Parallel calls still fail.\nASSISTANT: Deduplicated refresh.",
          userTurnCount: 2,
        });
        assert.deepStrictEqual(second, {
          skip: false,
          title: "Retry auth refresh",
          task: "Hardened token refresh",
          problem: "Expired token failed parallel calls.",
          solution: "Deduplicated refresh in auth.ts.",
          postmortem: {
            introducedBy: "Each request refreshed independently.",
            resolvedBy: "Share one in-flight promise.",
          },
        });
        const feature = yield* textGeneration.generateProjectMemoryEntry({
          ...baseInput,
          threadTitle: "Export reports",
          conversation: "USER: Add CSV exports.\nASSISTANT: Added a download action.",
        });
        assert.strictEqual(feature.skip, false);
        assert.isNull(feature.postmortem);
        assert.deepStrictEqual(operations, [
          "generateProjectMemoryEntry",
          "generateProjectMemoryEntry",
          "generateProjectMemoryEntry",
        ]);
      }),
  );
});
