/// <reference lib="dom" />
import { expect } from "e2e";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./t3.ts";

const PLAN = `# Release plan

* Ship the *first* build
* Write the notes

> [!NOTE]
> Needs a review.

\`\`\`mermaid
flowchart LR
  Build --> Test
\`\`\`

| Step | Owner |
|---|---|
| Build | Ada |
`;

test(
  "A Markdown file is edited the way it looks and keeps its own style",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("documentation", { "plan.md": PLAN, "other.md": "Other\n" });
    const thread = await t3.thread({
      project,
      title: "Release",
      messages: [
        'See :codex-file-citation{path="plan.md"} and :codex-file-citation{path="other.md"}',
      ],
    });
    const saved = () =>
      runPromise(FileSystem.FileSystem.use((fs) => fs.readFileString(`${project}/plan.md`)));

    await t3.open(thread);
    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^plan\.md/).tap();
    const editor = screen.getByRole("textbox", "Markdown document");
    await editor.waitFor();
    await app.screenshot("markdown-opens-as-it-looks");

    await editor.getByText("Write the notes").tap();
    await browser.keyboard.press("End");
    await browser.keyboard.type(" and **post** them");
    await app.screenshot("markdown-edited");
    await expect
      .poll(saved)
      .toBe(PLAN.replace("Write the notes", "Write the notes and **post** them"));

    await screen.getByRole("button", "Show markdown source").tap();
    await browser.locator('[data-content][contenteditable="true"]').waitFor();
    await app.screenshot("markdown-source");
    await screen.getByRole("button", "Close", { exact: true }).tap();
    await screen.getByRole("link", /^other\.md/).tap();
    await screen.getByRole("button", "Show rendered markdown").waitFor();
  },
);
