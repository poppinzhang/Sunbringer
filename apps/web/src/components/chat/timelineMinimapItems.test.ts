import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import {
  markdownPlainText,
  resolveTimelineMinimapPreview,
  deriveTimelineMinimapItems,
} from "./timelineMinimapItems";

describe("deriveTimelineMinimapItems", () => {
  it.each(["", "Ultrathink:\n"])(
    "omits bootstrap text from the minimap label and tooltip (%j)",
    (prefix) => {
      const at = "2026-10-01T00:00:00Z";
      const items = deriveTimelineMinimapItems([
        {
          kind: "message",
          id: "image-only",
          createdAt: at,
          showAssistantMeta: false,
          showAssistantCopyButton: false,
          assistantCopyStreaming: false,
          message: {
            id: MessageId.make("image-only"),
            role: "user",
            text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            runId: null,
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ]);
      expect(items).toEqual([{ id: "image-only", rowIndex: 0, userText: "", assistantText: null }]);
      expect(resolveTimelineMinimapPreview(items[0]!)?.userText).toBeNull();
    },
  );
});

describe("resolveTimelineMinimapPreview", () => {
  it("previews a thread autolink as prose, not its URL", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "Started <t3-thread://v2/env-1/thread-1> and [Fix CI](t3-thread://v2/env-1/t2).",
    });
    expect(preview?.assistantText).toBe("Started a thread and Fix CI.");
  });

  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "Array[int](0) misses on a cold start.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
      comment: "why *twice*?",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("init"),
      label: "__init__.py",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this **now**?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "Array[int](0) misses on a cold start. Comment: why *twice*? Where do __init__.py and math.ts cover this now?",
    );
  });

  it("runs a tight list item's inline text together, as in a paragraph", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "Done:\n\n- **Cache**: warm on start.\n- Run `vp test`, then [ship](https://example.com/ship).",
    });
    expect(preview?.assistantText).toBe("Done: Cache: warm on start. Run vp test, then ship.");
    const nested = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "- **One**\n  - two\n\n  three\n- ```\n  four\n  ```",
    });
    expect(nested?.assistantText).toBe("One two three four");
  });

  it("leaves footnote markers and the footnote list out of the preview", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Checked the cache first[^1] and it was stale.\n\n[^1]: Redis TTL is 60s.",
    });
    expect(preview?.assistantText).toBe("Checked the cache first and it was stale.");
  });

  it("does not split a surrogate pair at the preview slice boundary", () => {
    const linkStart = "[Build log](https://example.com/builds/1042/log?sig=";
    const linkEnd = ") ";
    const pad = "a".repeat(1_499 - linkStart.length - linkEnd.length);
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: `${linkStart}${pad}${linkEnd}🎉 the release build passed`,
      assistantText: null,
    });
    expect(preview?.userText).toBe("Build log");
  });

  it("keeps angle-bracket text literal in user messages while preserving thread autolinks", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText:
        "Fix <Button> focus and Promise<string> handling in <t3-thread://v2/env-1/thread-1>",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Fix <Button> focus and Promise<string> handling in a thread");
  });

  it("previews a known model mention as its slug only where the message shows a chip", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("notes"),
      label: "model:codex/notes.md",
    });
    const known = new Set(["codex/o1", "codex/o3", "codex/o4[1m]", "my_codex/gpt_5_4_mini"]);
    let catalogReads = 0;
    const catalog = () => {
      catalogReads += 1;
      return (instanceId: string, model: string) => known.has(`${instanceId}/${model}`);
    };
    const preview = resolveTimelineMinimapPreview(
      {
        id: "turn-1",
        rowIndex: 0,
        userText: `# Plan for model:codex/o1\n\nAsk model:my_codex/gpt_5_4_mini, not \`model:codex/o1\`, [model:codex/o1](https://example.org) or model:missing/custom, about ${file}\n\n- then **model:codex/o4[1m]**\n\n| Model |\n| --- |\n| model:codex/o3 |\n\n\`\`\`\nmodel:codex/o3\n\`\`\``,
        assistantText: "Ran “model:codex/o1” and model:codex/o1-extra.",
      },
      catalog,
    );
    expect(preview?.userText).toBe(
      "Plan for model:codex/o1 Ask gpt_5_4_mini, not model:codex/o1, model:codex/o1 or model:missing/custom, about model:codex/notes.md then o4[1m] Model o3 model:codex/o3",
    );
    expect(preview?.assistantText).toBe("Ran “o1” and model:codex/o1-extra.");
    expect(catalogReads).toBe(2);

    resolveTimelineMinimapPreview(
      { id: "turn-2", rowIndex: 1, userText: "# model:codex/o1", assistantText: "No mention." },
      catalog,
    );
    expect(catalogReads).toBe(2);
  });
  it("keeps mentions in the block a preview is cut in, where later text can change them", () => {
    const catalog = () => (instanceId: string, model: string) =>
      `${instanceId}/${model}` === "codex/o1";
    const cutAfterO1 = `${"Ask model:codex/o1 [Details](https://example.org/".padEnd(1_483, "a")}) model\\:codex/o1`;
    expect(cutAfterO1).toHaveLength(1_500);
    const preview = resolveTimelineMinimapPreview(
      {
        id: "turn-1",
        rowIndex: 0,
        // The cut leaves `model:codex/o1` of an unknown model, and of a heading's text.
        userText: `${cutAfterO1}-extra`,
        assistantText: `Ask model:codex/o1 first.\n\nThen model:codex/o1 ${"a".repeat(1_500)}\n===`,
      },
      catalog,
    );
    expect(preview?.userText).toBe("Ask model:codex/o1 Details model:codex/o1");
    expect(preview?.assistantText).toMatch(/^Ask o1 first\. Then model:codex\/o1 a+$/);

    // A definition past the cut makes the bracketed text a link's label, which the message leaves as written.
    const labelled = resolveTimelineMinimapPreview(
      {
        id: "turn-3",
        rowIndex: 2,
        userText: null,
        assistantText: `Use model:codex/o1. See [model:codex/o1][docs] and [the *new* model:codex/o1].\n\nThen model:codex/o1 again.\n\n${"a".repeat(1_550)}\n\n[docs]: https://example.org`,
      },
      catalog,
    );
    expect(labelled?.assistantText).toMatch(
      /^Use o1\. See \[model:codex\/o1\]\[docs\] and \[the new model:codex\/o1\]\. Then o1 again\. a+$/,
    );

    const whole = resolveTimelineMinimapPreview(
      { id: "turn-2", rowIndex: 1, userText: cutAfterO1, assistantText: null },
      catalog,
    );
    expect(whole?.userText).toBe("Ask o1 Details o1");
  });
  it("keeps single tildes as the user message bubble shows them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "Deploy takes 2~3 days, review 4~5 days",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Deploy takes 2~3 days, review 4~5 days");
  });
  it("leaves out a GitHub alert marker the message shows as the callout's label", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "> [!NOTE]  \n> Run the tests first.",
      assistantText: "Done.\n\n> [!warning]\n> The cache is cold.\n\n> [!TIP] Keep this.",
    });
    expect(preview?.userText).toBe("Run the tests first.");
    expect(preview?.assistantText).toBe("Done. The cache is cold. [!TIP] Keep this.");
    expect(markdownPlainText("> \\[!NOTE\\]\n> Literal.")).toBe("[!NOTE] Literal.");
  });
  it("runs the text inside inline HTML together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>",
    });
    expect(preview?.assistantText).toBe("Press Ctrl+C, then vp test.");
  });
  it("previews Codex citations, follow-ups and templates as the chip and label they show", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText:
        'Is <div class="x"> in :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} or `:codex-file-citation{path="/a.ts"}`?',
      assistantText:
        'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}',
    });
    expect(preview?.userText).toBe(
      'Is <div class="x"> in app.ts or :codex-file-citation{path="/a.ts"}?',
    );
    expect(preview?.assistantText).toBe(
      "See app.ts and run vp test. Hello World (Document template)",
    );
  });

  it("runs the text inside u, mark and small together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>",
    });
    expect(preview?.assistantText).toBe("Note: run vp test. See docs.");
  });

  it("runs the text inside a details summary together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>",
    });
    expect(preview?.assistantText).toBe("Test output (vp test) All 12 tests passed.");
  });

  it("runs the text inside a definition list's terms and details together", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>",
    });
    expect(preview?.assistantText).toBe("--force: Skips the check.");
  });

  it("keeps raised and lowered numbers apart from the digits before them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
    });
    expect(preview?.assistantText).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
  });

  it("keeps paragraphs inside a definition's details apart", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>",
    });
    expect(preview?.assistantText).toBe("Term One. Two.");
  });

  it("keeps task list markers, as copied text does", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "- [x] Ship it\n- [ ] Tell people",
      assistantText: "- [x] Tests\n\n- [ ] Docs",
    });
    expect(preview?.userText).toBe("[x] Ship it [ ] Tell people");
    expect(preview?.assistantText).toBe("[x] Tests [ ] Docs");
  });

  it("keeps adjacent badge labels apart, linked or not", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
    });
    expect(preview?.assistantText).toBe("build coverage license");
  });
});
