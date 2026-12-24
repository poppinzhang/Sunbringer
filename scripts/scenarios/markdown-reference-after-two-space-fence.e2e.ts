import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A long Markdown preview resolves a reference after an indented fence",
  WEB,
  async ({ t3, app, screen }) => {
    const markdown =
      "[Release notes][release]\n\n" +
      "Background for this release. ".repeat(180) +
      "\n\n## Appendix\n\n  ```text\n  example\n  ```\n[release]: https://example.com/releases\n";
    const documentation = await t3.project("documentation", { "release.md": markdown });
    // Files of another project are rendered for reading. A project's own open in the editor.
    const thread = await t3.thread({
      project: await t3.project("demo"),
      title: "Release",
      messages: [`See :codex-file-citation{path="${documentation}/release.md"}`],
    });
    await t3.open(thread);

    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^release\.md/).tap();
    await screen.getByText("Background for this release.", { exact: false }).waitFor();
    await app.screenshot("indented-fence-reference");
    await expect(screen.getByRole("link", "Release notes")).toBeVisible();
  },
);
