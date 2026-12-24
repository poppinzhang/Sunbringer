import { Editor } from "@milkdown/core";
import { liftListItem } from "@milkdown/prose/schema-list";
import { EditorState, TextSelection } from "@milkdown/prose/state";
import type { Node } from "@milkdown/prose/model";
import { describe, expect, it } from "vite-plus/test";

import { createMarkdownCodec } from "./codec.ts";
import { markdownDocumentPlugins } from "./documentPlugins.ts";
import { lineAtPosition, positionAtLine } from "./sourceLines.ts";

const TYPED = "XYZ";

async function setup(options = { math: false }) {
  const editor = await Editor.make()
    .enableView(false)
    .use(markdownDocumentPlugins(options))
    .create();
  return createMarkdownCodec(editor.ctx);
}

function loadText(codec: Awaited<ReturnType<typeof setup>>, source: string) {
  const loaded = codec.load(source);
  if (!loaded) throw new Error("The source has text that no block stands for.");
  return { loaded, state: EditorState.create({ doc: loaded.doc }) };
}

/** The position right after the first place that shows `text`. */
function after(doc: Node, text: string): number {
  let found = -1;
  doc.descendants((node, position) => {
    const at = found < 0 ? (node.text?.indexOf(text) ?? -1) : -1;
    if (at >= 0) found = position + at + text.length;
  });
  if (found < 0) throw new Error(`Nothing shows "${text}".`);
  return found;
}

const typeAfter = (state: EditorState, text: string, typed = TYPED) =>
  state.apply(state.tr.insertText(typed, after(state.doc, text)));

describe("markdown codec", () => {
  it.each([
    ["a setext heading", "Setext title\n------------\n\nText\n", "Setext"],
    ["a closed ATX heading", "#### Closed ####\n", "Closed"],
    ["an ordered list that repeats its number", "1. first\n1. second\n1. third\n", "second"],
    ["a list indented by four spaces", "* one\n    * nested\n    * other\n* two\n", "nested"],
    ["a list that starts with a list", "- 1. Prepare\n- 2. Merge\n- Rules\n", "Merge"],
    ["a line that ends in two spaces", "Hard break  \nnext line\n", "Hard"],
    ["a paragraph with bare addresses", "See https://a.dev/x_y?a=1&b=2 or me@a.dev.\n", "See"],
    ["the address itself", "See https://a.dev/x_y for more.\n", "a.dev"],
    ["a wrapped line that opens with an address", "- See\n  https://a.dev/x here\n- two\n", "here"],
    ["a link whose text is an address", "Mail [me@a.dev](mailto:me@a.dev) now.\n", "now"],
    [
      "reference links",
      "A [full][ref], [short] one.\n\n[ref]: https://a.dev 'T'\n[short]: <b>\n",
      "one",
    ],
    ["an empty anchor link", "[](#anchor)\n\nText\n", "Text"],
    [
      "needless and needed escapes",
      "1\\. AT&T, 2 * 3, \\*star\\*, &copy; a_b <x, [a] list\n",
      "list",
    ],
    ["bold that ends in CJK punctuation", "他说：**“引号”**后面的字。**注意：**冒号。\n", "后面"],
    ["nested emphasis", "It is **_really_** good\n", "really"],
    ["a GitHub alert", "> [!NOTE]\n> Mind *this*.\n", "Mind"],
    [
      "syntax the editor does not know",
      "See [[Page]], {{ value }}, ==mark== and \\(x_i\\)\n",
      "See",
    ],
    ["inline HTML", "Press <kbd>Ctrl</kbd>+<kbd>C</kbd> <!-- hi --> now\n", "now"],
    ["an HTML block", '<p align="center">\n  <img src="a.png">\n</p>\n\nText\n', "center"],
    ["a compact table", "|a|b|\n|---|:-:|\n|foo|`x \\| y`|\n", "foo"],
    ["a table with short rows", "| a | b |\n| - | - |\n| foo |\n", "foo"],
    ["a footnote", "Text[^1] here.\n\n[^1]: The note.\n", "The note"],
    ["fence details", '~~~ts title="x.ts" {1,3}\nconst a = 1;\n~~~\n', "const"],
    ["indented code", "para\n\n    indented code\n\nend\n", "indented"],
    ["a code span over two lines", "Run `vp run\n--all` and wait\n", "wait"],
    ["frontmatter", "---\ntitle: One\n---\n\n# Hi\n", "One"],
    ["the block after frontmatter", "---\ntitle: One\n---\n\nHello [a](b?c=1&d=2)\n", "Hello"],
    ["a file without a last line break", "Hello\n\nWorld", "World"],
    ["Windows line endings", "# Title\r\n\r\nHello *there*\r\n\r\n- a\r\n- b\r\n", "Hello"],
    ["mixed line endings", "Text\n\n```\none\r\ntwo\r\n```\n", "two"],
  ])("adds only the typed text to %s", async (_name, source, place) => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, source);
    expect(codec.save(loaded, loaded.doc)).toBe(source);
    expect(codec.save(loaded, typeAfter(state, place).doc)).toBe(
      source.replace(place, `${place}${TYPED}`),
    );
  });

  it("keeps formulas and the paragraph around them as they were written", async () => {
    const codec = await setup({ math: true });
    const source = "Area \\(x_i^2\\) and $a*b*c$ here\n\n\\[\ny = x\n\\]\n\n> $$\n> z\n> $$\n";
    const { loaded, state } = loadText(codec, source);
    expect(codec.save(loaded, typeAfter(state, "here").doc)).toBe(
      source.replace("here", `here${TYPED}`),
    );
    expect(codec.save(loaded, typeAfter(state, "z").doc)).toBe(source.replace("z", `z${TYPED}`));
  });

  it("lines a padded table up again", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "| a   | b |\n| --- | - |\n| foo | x |\n");
    expect(codec.save(loaded, typeAfter(state, "foo").doc)).toBe(
      "| a      | b |\n| ------ | - |\n| fooXYZ | x |\n",
    );
  });

  it("escapes typed text only where it would read as Markdown", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "Text\n");
    const typed = " R&D, a_b, 2 * 3 < 4, https://a.dev/x_y, <b> and *not bold*";
    expect(codec.save(loaded, typeAfter(state, "Text", typed).doc)).toBe(
      "Text R&D, a_b, 2 * 3 < 4, https://a.dev/x_y, \\<b> and \\*not bold*\n",
    );
  });

  it("gives back the source once an edit is taken back", async () => {
    const codec = await setup();
    const source = "* a\n    * b\n\nText & more\n";
    const { loaded, state } = loadText(codec, source);
    const edited = typeAfter(state, "Text");
    expect(codec.save(loaded, edited.doc)).toBe(source.replace("Text", "TextXYZ"));
    const end = after(edited.doc, TYPED);
    const back = edited.apply(edited.tr.delete(end - TYPED.length, end));
    expect(codec.save(loaded, back.doc)).toBe(source);
  });

  it("leaves the file alone while a new paragraph is empty", async () => {
    const codec = await setup();
    const source = "One\n\nTwo\n";
    const { loaded, state } = loadText(codec, source);
    const split = state.apply(state.tr.split(after(state.doc, "One")));
    expect(codec.save(loaded, split.doc)).toBe(source);
    const typed = split.apply(split.tr.insertText("New", after(split.doc, "One") + 2));
    expect(codec.save(loaded, typed.doc)).toBe("One\n\nNew\n\nTwo\n");
  });

  it("keeps two lists apart when the heading between them goes", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "- a\n\n## Heading\n\n- b\n");
    const heading = after(state.doc, "Heading") - "Heading".length - 1;
    const doc = state.tr.delete(heading, heading + "Heading".length + 2).doc;
    expect(codec.save(loaded, doc)).toBe("- a\n\n* b\n");
  });

  it("keeps two paragraphs apart when the heading between them goes", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "one\n# Heading\ntwo\n");
    const heading = after(state.doc, "Heading") - "Heading".length - 1;
    const doc = state.tr.delete(heading, heading + "Heading".length + 2).doc;
    expect(codec.save(loaded, doc)).toBe("one\n\ntwo\n");
  });

  it("does not let a rule at the top open a frontmatter", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "---\n\nText\n");
    const rule = state.schema.nodes.hr!.create();
    const doc = state.tr.insert(state.doc.content.size, rule).doc;
    expect(codec.save(loaded, doc)).toBe("***\n\nText\n\n---\n");
  });

  it("changes only the list item that leaves its list", async () => {
    const codec = await setup();
    const { loaded, state } = loadText(codec, "* a & b\n    * c\n* d_e\n");
    const inside = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, after(state.doc, "c"))),
    );
    let doc = inside.doc;
    liftListItem(state.schema.nodes.list_item!)(inside, (tr) => (doc = tr.doc));
    expect(codec.save(loaded, doc)).toBe("* a & b\n* c\n* d_e\n");
  });

  it("finds source lines for positions, and positions for lines", async () => {
    const codec = await setup();
    const source =
      "---\ntitle: x\n---\n\n# Head\n\nwraps\nhere\n\n- 1. deep\n- item\n\n  ```js\n  first\n  second\n  ```\n\n| a | b |\n| - | - |\n| c | d |\n\n    indented\n";
    const { loaded } = loadText(codec, source);
    const lines = source.split("\n");
    for (const text of [
      "title",
      "Head",
      "wraps",
      "here",
      "deep",
      "item",
      "second",
      "d",
      "indented",
    ]) {
      const line = lineAtPosition(loaded, after(loaded.doc, text));
      expect(lines[line - 1]).toContain(text);
      expect(lineAtPosition(loaded, positionAtLine(loaded, line))).toBe(line);
    }
  });
});
