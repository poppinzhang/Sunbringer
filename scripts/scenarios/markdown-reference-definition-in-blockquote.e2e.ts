import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A Markdown link can use a reference definition in a later blockquote",
  WEB,
  async ({ t3, app, screen }) => {
    const markdown = [
      "[Release notes][release]",
      "",
      "Background paragraph. ".repeat(220),
      "",
      "## Sources",
      "",
      "> [release]: https://example.com/releases",
      "",
    ].join("\n");
    const documentation = await t3.project("documentation", { "sources.md": markdown });
    // Files of another project are rendered for reading. A project's own open in the editor.
    const thread = await t3.thread({
      project: await t3.project("demo"),
      title: "Source notes",
      messages: [`See :codex-file-citation{path="${documentation}/sources.md"}`],
    });
    await t3.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^sources\.md/).tap();
    await screen.getByText("Background paragraph.", { exact: false }).waitFor();
    await app.screenshot("reference-definition-in-blockquote");
    expect(await screen.getByRole("link", "Release notes", { exact: true }).count()).toBe(1);
  },
);
