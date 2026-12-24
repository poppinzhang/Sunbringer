import { Editor } from "@milkdown/core";
import { createMarkdownCodec } from "@t3tools/client-runtime/markdown-editor/codec";
import { markdownDocumentPlugins } from "@t3tools/client-runtime/markdown-editor/document-plugins";
import { describe, expect, it } from "vite-plus/test";

import {
  addressHref,
  definitionsOf,
  previewMarkdown,
  quietCaret,
  rendersAlone,
  sourceRangesIn,
} from "./sourceRanges.logic";

async function documentOf(markdown: string) {
  const editor = await Editor.make()
    .enableView(false)
    .use(markdownDocumentPlugins({ math: true }))
    .create();
  return createMarkdownCodec(editor.ctx).load(markdown)!.doc;
}

describe("rendersAlone", () => {
  it.each([
    ["<kbd>K</kbd>", true],
    ["<br>", true],
    ['<p align="center">\n  <img src="a.png">\n</p>', true],
    ["<details>\n<summary>More</summary>", false],
    ["</details>", false],
    ["<!-- a note -->", false],
    ['<a name="top"></a>', false],
  ])("%s: %s", (html, expected) => {
    expect(rendersAlone(html)).toBe(expected);
  });
});

describe("previewMarkdown", () => {
  it.each([
    ["an image of its own", "![a](a.png)", ["![a](a.png)"]],
    ["an image among words", "See ![a](a.png) here", ["![a](a.png)&#8203;"]],
    ["a linked image", "[![a](a.png)](https://a.dev)", ["[![a](a.png)](<https://a.dev>)"]],
    [
      "an image that a definition names",
      "![a][one]\n\n[one]: a.png",
      ["![a][one]\n\n[one]: a.png", null],
    ],
    ["a diagram", "```mermaid\nflowchart\n```", ["````mermaid\nflowchart\n````"]],
    ["formulas", "$x$\n\n$$\ny\n$$", ["$x$", "$$\ny\n$$"]],
    ["an alert", "> [!NOTE]\n> Text", ["[!NOTE]"]],
    ["words that only look like an alert", "> [!NOTE] Text", []],
    ["a bare address", "https://a.dev", [null]],
  ])("shows %s", async (_name, markdown, expected) => {
    const doc = await documentOf(markdown);
    const ranges = sourceRangesIn(doc, 0, doc.content.size);
    expect(ranges.map((range) => previewMarkdown(range, definitionsOf(doc)))).toEqual(expected);
  });
});

describe("quietCaret", () => {
  it.each([
    ["<p>Logo</p>\n\n[![ci](a.svg)](b) more\n\n# Title", "Title"],
    ["> [!NOTE]\n> Read this\n\nText", "Text"],
    ["Text with $x$ in it", "Text with "],
  ])("opens %j at %j", async (markdown, text) => {
    const { $from } = quietCaret(await documentOf(markdown), 0);
    expect([$from.parentOffset, $from.nodeAfter?.text]).toEqual([0, text]);
  });
});

it.each([
  ["www.a.dev", "http://www.a.dev"],
  ["me@a.dev", "mailto:me@a.dev"],
  ["<https://a.dev/x>", "https://a.dev/x"],
])("follows the bare address %s to %s", (source, href) => {
  expect(addressHref(source)).toBe(href);
});
