import { describe, expect, it } from "vite-plus/test";

import {
  describeNotePrefix,
  joinNoteLine,
  parseNoteLines,
  pasteNoteSource,
  serializeNoteLines,
  splitNoteLine,
  type NoteLine,
} from "./ProjectNoteEditor.logic";

describe("note Markdown lines", () => {
  it.each([
    ["# Title", { kind: "heading", level: 1 }, "Title"],
    ["### Sub  spaced", { kind: "heading", level: 3 }, "Sub  spaced"],
    ["- item", { kind: "bullet", indent: "", marker: "-" }, "item"],
    ["  * nested", { kind: "bullet", indent: "  ", marker: "*" }, "nested"],
    ["- [ ] todo", { kind: "task", indent: "", marker: "-", checked: false }, "todo"],
    ["\t+ [X] done", { kind: "task", indent: "\t", marker: "+", checked: true }, "done"],
    ["- [ ]", { kind: "task", indent: "", marker: "-", checked: false }, ""],
    ["#### too deep", { kind: "text" }, "#### too deep"],
    ["#hashtag", { kind: "text" }, "#hashtag"],
    ["1. ordered", { kind: "text" }, "1. ordered"],
    ["-", { kind: "text" }, "-"],
    ["- [ ]glued", { kind: "bullet", indent: "", marker: "-" }, "[ ]glued"],
  ])("reads %j", (source, format, text) => {
    const line = splitNoteLine(source);
    expect(describeNotePrefix(line.prefix)).toEqual(format);
    expect(line.text).toBe(text);
  });

  it("writes back every source line it did not change, character for character", () => {
    const source = [
      "# Title",
      "",
      "##  two spaces",
      "#",
      "* star",
      "+ plus",
      "  - nested",
      "\t- tabbed",
      "- [ ] open",
      "- [x] done",
      "* [X] upper",
      "- [ ]",
      "- [ ] ",
      "- ",
      "# ",
      "1. ordered",
      "> quote",
      "```ts",
      "  const a = 1;",
      "```",
      "| a | b |",
      "**bold** and `code`",
      "\\# escaped",
      "\\\\# twice",
      "\\plain backslash",
      "- \\[ ] escaped box",
      "trailing spaces   ",
      "windows\r",
      "## heading\r",
      "",
    ].join("\n");
    expect(serializeNoteLines(parseNoteLines(source))).toBe(source);
  });

  // Text the user kept literal (by undoing an automatic format) must not turn into that block the
  // next time the note loads.
  it.each<[NoteLine, string]>([
    [{ prefix: "", text: "# not a heading" }, "\\# not a heading"],
    [{ prefix: "", text: "- " }, "\\- "],
    [{ prefix: "", text: "  * indented" }, "\\  * indented"],
    [{ prefix: "", text: "\\# with backslash" }, "\\\\# with backslash"],
    [{ prefix: "- ", text: "[ ] not a task" }, "- \\[ ] not a task"],
    [{ prefix: "- [ ]", text: "typed into a bare box" }, "- [ ] typed into a bare box"],
    [{ prefix: "# ", text: "- heading with a dash" }, "# - heading with a dash"],
  ])("keeps %j the same line through its source %j", (line, source) => {
    expect(joinNoteLine(line)).toBe(source);
    expect(joinNoteLine(splitNoteLine(source))).toBe(source);
    expect(splitNoteLine(source).text).toBe(line.text);
  });
});

describe("pasting Markdown source", () => {
  const cut = (prefix: string, text: string, offset: number) => ({
    line: { prefix, text },
    offset,
  });
  const paste = (
    head: ReturnType<typeof cut>,
    source: string,
    tail: ReturnType<typeof cut> = head,
  ) => {
    const { lines, caret } = pasteNoteSource(head, tail, source);
    return { source: serializeNoteLines(lines), caret };
  };

  it.each([
    ["an empty line takes the pasted blocks", cut("", "", 0), "# A\n- [ ] b\nc", "# A\n- [ ] b\nc"],
    ["text after other text stays literal", cut("", "see ", 4), "- x", "see - x"],
    ["a styled line keeps its style for plain text", cut("- ", "", 0), "milk", "- milk"],
    [
      "the rest of a list line continues the list",
      cut("- [x] ", "ab", 1),
      "1\n2",
      "- [x] a1\n- [ ] 2b",
    ],
    ["blank lines and a trailing newline survive", cut("", "", 0), "a\n\nb\n", "a\n\nb\n"],
    ["Windows line endings are normalized", cut("", "", 0), "a\r\nb", "a\nb"],
  ])("%s", (_name, head, source, expected) => {
    expect(paste(head, source).source).toBe(expected);
  });

  it("replaces a range across lines and leaves the caret after the pasted text", () => {
    const result = paste(cut("# ", "Title", 2), "X\n- y", cut("", "tail", 1));
    expect(result).toEqual({ source: "# TiX\n- yail", caret: { line: 1, offset: 1 } });
  });
});
