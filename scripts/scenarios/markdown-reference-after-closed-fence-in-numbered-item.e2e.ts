import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A long Markdown preview resolves a reference defined after a fence in a list",
  WEB,
  async ({ t3, app, screen }) => {
    const markdown = [
      "[Release notes][release]",
      "",
      "Background for this release. ".repeat(180),
      "",
      "## Appendix",
      "",
      "100. Example",
      "     ```text",
      "     sample",
      "     ```",
      "",
      "     [release]: https://example.com/releases",
      "",
    ].join("\n");
    const documentation = await t3.project("documentation", { "release.md": markdown });
    // Files of another project are rendered for reading. A project's own open in the editor.
    const thread = await t3.thread({
      project: await t3.project("demo"),
      title: "Release notes",
      messages: [`See :codex-file-citation{path="${documentation}/release.md"}`],
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^release\.md/).tap();
    await screen.getByText("Background for this release.", { exact: false }).waitFor();
    await app.screenshot("reference-after-closed-fence");
    expect(await screen.getByRole("link", "Release notes").count()).toBe(1);
  },
);
