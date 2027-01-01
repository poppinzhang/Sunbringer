import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  formatSubagentProgress,
  subagentCardDetail,
  subagentCardPreview,
  subagentDetailPreview,
} from "./subagentDisplay.js";

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });

  it("cuts long previews without splitting a grapheme", () => {
    const preview = (prefix: string, grapheme: string) =>
      subagentDetailPreview({
        status: "running",
        progress: `${prefix}${grapheme}${"x".repeat(9)}`,
      });
    expect(preview("a".repeat(278), "🇺🇸")).toBe(`${"a".repeat(278)}…`);
    expect(preview("a".repeat(276), "👩‍💻")).toBe(`${"a".repeat(276)}…`);
    expect(preview("a".repeat(279), "e\u0301")).toBe(`${"a".repeat(279)}…`);
  });
});

describe("subagent card text", () => {
  it("drops Markdown syntax and keeps the words", () => {
    const result =
      "Summary.\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`\n- see [docs](https://a.dev)";
    const text = "Summary. Follow-up Result: fixed all of snake_case see docs";
    expect(subagentCardDetail(result)).toBe(text);
    expect(subagentCardPreview({ status: "completed", result })).toBe(text);
    expect(subagentCardPreview({ status: "running", progress: "_Reading_ files" })).toBe(
      "Reading files",
    );
  });

  it("keeps characters that are not Markdown syntax", () => {
    for (const literal of [
      "The parser treats # as a comment marker.",
      "Issue #12: 2 * 3 * 4 = 24 and a*b*c",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Renamed my_var_name in __init__.py and _private_ones",
    ]) {
      expect(subagentCardDetail(literal)).toBe(literal);
      expect(subagentCardPreview({ status: "completed", result: literal })).toBe(literal);
    }
    expect(subagentCardDetail("**Added** `__init__.py` under `src/**/*.ts`")).toBe(
      "Added __init__.py under src/**/*.ts",
    );
  });

  it("hides the placeholder a child task ends with", () => {
    const result = "Child task ended with status completed";
    expect(subagentCardDetail(result)).toBeNull();
    expect(subagentCardPreview({ status: "completed", result })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
  ])("strips image and link markup from %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});

describe("built-in MCP tool progress formatting", () => {
  it.each([
    ["t3-code.preview_open", "Opening a page in the preview browser"],
    ["t3-code.preview_evaluate", "Evaluating script in the preview browser"],
    ["t3-code-direct.delegate_task", "Delegating a child task"],
    ["mcp__t3-code__preview_open", "Opening a page in the preview browser"],
    ["t3-code.pull_request_read", "Read a pull request"],
    ["t3-code.sunbringer_submit_output", "Submit the result"],
  ])("formats built-in tool progress %s as %s", (progress, expected) => {
    expect(formatSubagentProgress(progress)).toBe(expected);
    expect(formatSubagentProgress(`  ${progress}  `)).toBe(expected);
    expect(subagentDetailPreview({ status: "running", progress })).toBe(expected);
    expect(subagentCardPreview({ status: "running", progress })).toBe(expected);
  });

  it("returns null for empty progress", () => {
    expect(formatSubagentProgress(null)).toBeNull();
    expect(formatSubagentProgress(undefined)).toBeNull();
    expect(formatSubagentProgress("   ")).toBeNull();
  });

  it("localizes built-in tool progress with the active message resolver", () => {
    const translations: Readonly<Record<string, string>> = {
      "Opening a page in the preview browser": "在预览浏览器中打开页面（进行中）",
      "Read a pull request": "读取拉取请求",
    };
    const resolve: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return (translations[String(english)] ?? english) as typeof english;
    };

    expect(formatSubagentProgress("t3-code.preview_open", resolve)).toBe(
      "在预览浏览器中打开页面（进行中）",
    );
    expect(
      subagentDetailPreview({ status: "running", progress: "t3-code.preview_open" }, resolve),
    ).toBe("在预览浏览器中打开页面（进行中）");
    expect(
      subagentCardPreview({ status: "running", progress: "t3-code.pull_request_read" }, resolve),
    ).toBe("读取拉取请求");
    expect(
      subagentCardPreview(
        { status: "running", progress: "t3-code.sunbringer_submit_output" },
        resolve,
      ),
    ).toBe("Submit the result");
  });

  it("leaves titles, commands, markdown, third-party tools, free-form sentences, and results untouched", () => {
    for (const literal of [
      "Opening a page in the preview browser",
      "pnpm test preview_open",
      "sunbringer-cli check foo_preview_open",
      "Checking t3-code.preview_open output",
      "preview_open completed",
      "linear.list_issues",
      "mcp__github__create_issue",
      "t3-code.unknown_tool",
    ]) {
      expect(formatSubagentProgress(literal)).toBe(literal);
      expect(subagentDetailPreview({ status: "running", progress: literal })).toBe(literal);
      expect(subagentCardPreview({ status: "running", progress: literal })).toBe(literal);
    }

    expect(formatSubagentProgress("_Reading_ files")).toBe("_Reading_ files");

    expect(subagentCardPreview({ status: "running", progress: "`t3-code.preview_open`" })).toBe(
      "t3-code.preview_open",
    );
    expect(subagentDetailPreview({ status: "completed", result: "t3-code.preview_open" })).toBe(
      "t3-code.preview_open",
    );
    expect(subagentCardPreview({ status: "completed", result: "t3-code.preview_open" })).toBe(
      "t3-code.preview_open",
    );
  });
});
