import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vite-plus/test";

import {
  activeNoteKind,
  breakNoteLine,
  indentNoteLines,
  insertNoteSource,
  liftNoteLine,
  noteDocJson,
  noteMarkdown,
  PROJECT_NOTE_EXTENSIONS,
  toggleNoteChecks,
  toggleNoteFormat,
  type NoteCommand,
} from "./ProjectNoteEditor.extensions";

const schema = getSchema(PROJECT_NOTE_EXTENSIONS);

// `|` marks the caret in a note's Markdown; two of them mark a selection.
function stateOf(marked: string): EditorState {
  const marks: Array<{ line: number; at: number }> = [];
  const sources = marked.split("\n").map((source, line) => {
    const parts = source.split("|");
    let at = 0;
    for (const part of parts.slice(0, -1)) {
      at += part.length;
      marks.push({ line, at });
    }
    return parts.join("");
  });
  const doc = schema.nodeFromJSON(noteDocJson(sources.join("\n")));
  const position = ({ line, at }: { line: number; at: number }) => {
    let pos = 0;
    for (let index = 0; index < line; index++) pos += doc.child(index).nodeSize;
    const textStart = sources[line]!.length - doc.child(line).textContent.length;
    return pos + 1 + Math.max(0, at - textStart);
  };
  const [anchor = 1, head = anchor] = marks.map(position);
  return EditorState.create({ doc, selection: TextSelection.create(doc, anchor, head) });
}

function shown(state: EditorState): string {
  const { $head } = state.selection;
  return noteMarkdown(state.doc)
    .split("\n")
    .map((source, index) => {
      if (index !== $head.index(0)) return source;
      const at = source.length - $head.parent.textContent.length + $head.parentOffset;
      return `${source.slice(0, at)}|${source.slice(at)}`;
    })
    .join("\n");
}

/** The note after `command`, or null when the command declined the key. */
function run(command: NoteCommand, marked: string): string | null {
  let state = stateOf(marked);
  const handled = command(state, (tr) => {
    state = state.apply(tr);
  });
  return handled ? shown(state) : null;
}

describe("Enter", () => {
  it.each([
    ["- one|", "- one\n- |"],
    ["- [x] done|", "- [x] done\n- [ ] |"],
    ["  * deep|", "  * deep\n  * |"],
    ["- on|e", "- on\n- |e"],
    ["- [x] |done", "- [ ] \n- [x] |done"],
    ["- a\n- |", "- a\n|"],
    ["- a\n  - |", "- a\n- |"],
    ["## Plan|", "## Plan\n|"],
    ["## Pl|an", "## Pl\n## |an"],
    ["## |Plan", "\n## |Plan"],
    ["plain| text", "plain\n| text"],
    ["- a|b\n- c|d", "- a\n- |d"],
  ])("turns %j into %j", (before, after) => {
    expect(run(breakNoteLine(), before)).toBe(after);
  });

  it("with Shift opens a plain line instead of continuing the list", () => {
    expect(run(breakNoteLine(true), "- one|")).toBe("- one\n|");
  });
});

describe("Backspace at the start of a line", () => {
  it.each([
    ["- [ ] |todo", "|todo"],
    ["## |Plan", "|Plan"],
    ["- a\n  - |b", "- a\n- |b"],
    ["|plain", null],
    ["- to|do", null],
  ])("turns %j into %j", (before, after) => {
    expect(run(liftNoteLine, before)).toBe(after);
  });
});

describe("Tab on list lines", () => {
  it.each([
    // Declined keys fall through to the browser, which moves focus out of the note.
    ["- |a", 1, null],
    ["plain\n- |a", 1, null],
    ["|plain", 1, null],
    ["- a\n- |b", 1, "- a\n  - |b"],
    ["- a\n  - |b", 1, null],
    ["- a\n- |b\n- [ ] c|", 1, "- a\n  - b\n  - [ ] c|"],
    ["- a\n  - |b", -1, "- a\n- |b"],
    ["- |a", -1, null],
  ] as const)("on %j by %i gives %j", (before, direction, after) => {
    expect(run(indentNoteLines(direction), before)).toBe(after);
  });
});

describe("block styles", () => {
  it.each([
    ["|plain", { kind: "task" }, "- [ ] |plain"],
    ["- [x] |done", { kind: "task" }, "|done"],
    ["  * |nested", { kind: "task" }, "  * [ ] |nested"],
    ["- [x] |done", { kind: "bullet" }, "- |done"],
    ["- |item", { kind: "heading" }, "## |item"],
    ["# |Title", { kind: "heading" }, "|Title"],
    ["# |Title", { kind: "heading", level: 3 }, "### |Title"],
    // A style reaches every selected line but the blank ones between them.
    ["|a\n\n- b|", { kind: "bullet" }, "- a\n\n- b|"],
    ["- |a\n- b|", { kind: "bullet" }, "a\nb|"],
  ] as const)("toggling on %j with %j gives %j", (before, target, after) => {
    expect(run(toggleNoteFormat(target), before)).toBe(after);
  });

  it.each([
    ["|plain", null],
    ["## |Title", "heading"],
    ["- |a\n- [ ] b|", null],
    ["- [ ] |a\n\n- [x] b|", "task"],
  ])("reports the style of %j as %j", (marked, kind) => {
    expect(activeNoteKind(stateOf(marked))).toBe(kind);
  });

  it.each([
    ["- [ ] |a", "- [x] |a"],
    ["- [x] |a\n- [ ] b|", "- [x] a\n- [x] b|"],
    ["* [X] |a\n- [x] b|", "* [ ] a\n- [ ] b|"],
    ["- |not a task", null],
  ])("toggling the checks of %j gives %j", (before, after) => {
    expect(run(toggleNoteChecks, before)).toBe(after);
  });
});

describe("paste", () => {
  it.each([
    ["|", "## Plan\n- [ ] ship", "## Plan\n- [ ] ship|"],
    ["- [ ] buy |", "milk\n- [x] eggs\n", "- [ ] buy milk\n- [x] eggs\n- [ ] |"],
    ["keep |this| word", "that", "keep that| word"],
    ["# a|b\nc|d", "X", "# aX|d"],
  ])("into %j of %j gives %j", (before, source, after) => {
    expect(run(insertNoteSource(source), before)).toBe(after);
  });
});
