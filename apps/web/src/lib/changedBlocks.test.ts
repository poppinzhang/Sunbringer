import { Schema } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { describe, expect, it } from "vite-plus/test";

import { changedBlocks, redecorate } from "./changedBlocks";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", attrs: { level: { default: 0 } } },
    text: {},
  },
});
const { doc, paragraph } = schema.nodes;
const block = (text: string) => paragraph!.create(null, schema.text(text));
// Each block takes five positions.
const state = EditorState.create({
  doc: doc!.create(null, [block("one"), block("two"), block("six")]),
});

describe("changedBlocks", () => {
  it.each<[string, (tr: Transaction) => Transaction, { from: number; to: number } | null]>([
    ["nothing", (tr) => tr.setMeta("other", true), null],
    ["typed text", (tr) => tr.insertText("!", 7), { from: 5, to: 11 }],
    ["an attribute", (tr) => tr.setNodeAttribute(5, "level", 2), { from: 5, to: 10 }],
    ["a new block", (tr) => tr.insert(5, block("new")), { from: 5, to: 10 }],
    ["a removed block", (tr) => tr.delete(5, 10), { from: 5, to: 5 }],
    ["two edits", (tr) => tr.insertText("!", 12).insertText("?", 1), { from: 0, to: 17 }],
    // The mapping drops what was on a block that is put back as it was.
    ["a block put back", (tr) => tr.replaceWith(5, 10, tr.doc.child(1)), { from: 5, to: 10 }],
  ])("finds %s", (_name, edit, range) => {
    expect(changedBlocks(edit(state.tr))).toEqual(range);
  });
});

describe("redecorate", () => {
  it("leaves the blocks on both sides alone", () => {
    const widget = (position: number, key: string) =>
      Decoration.widget(position, () => null as never, { key });
    const set = DecorationSet.create(state.doc, [
      Decoration.node(0, 5, {}, { key: "node one" }),
      widget(5, "after one"),
      Decoration.node(5, 10, {}, { key: "node two" }),
      Decoration.inline(6, 9, {}, { key: "text two" }),
      widget(10, "after two"),
      Decoration.node(10, 15, {}, { key: "node six" }),
    ]);
    const next = redecorate(set, state.doc, { from: 5, to: 10 }, [widget(10, "new")]);
    expect(next.find().map(({ spec }) => spec.key as string)).toEqual(
      expect.arrayContaining(["node one", "after one", "node six", "new"]),
    );
    expect(next.find()).toHaveLength(4);
  });
});
