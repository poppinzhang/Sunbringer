import type { Mark, Node } from "@milkdown/prose/model";

import { SOURCE_MARK } from "./sourceRanges.ts";

// How Markdown writes a node, as opposed to what the node says.
const STYLE_ATTRS: Record<string, readonly string[]> = {
  bullet_list: ["marker", "spread"],
  ordered_list: ["delimiter", "spread"],
  list_item: ["label", "spread"],
  emphasis: ["marker"],
  strong: ["marker"],
};

function lookOf(type: string, attrs: Readonly<Record<string, unknown>>): string {
  const style = STYLE_ATTRS[type] ?? [];
  return JSON.stringify([type, Object.entries(attrs).filter(([name]) => !style.includes(name))]);
}

const PLAIN_TEXT = JSON.stringify(["text", []]);

// A bare address becomes a link by itself, so as plain text it says the same.
const isBareAddress = (mark: Mark, text: string) =>
  mark.type.name === SOURCE_MARK && mark.attrs.kind === "address" && !text.startsWith("<");

/** The stretches of a text block that look alike, as pairs of look and text. */
function textRuns(block: Node): [look: string, text: string][] {
  const runs: [string, string][] = [];
  const push = (look: string, text: string) => {
    const last = runs.at(-1);
    if (last?.[0] === look) last[1] += text;
    else if (text) runs.push([look, text]);
  };
  block.forEach((node) => {
    // A line that only wraps reads as a space.
    const wraps = node.type.name === "hardbreak" && node.attrs.isInline === true;
    const text = wraps ? " " : (node.text ?? "");
    const marks = node.marks.filter((mark) => !isBareAddress(mark, text));
    const looks = marks.map((mark) => lookOf(mark.type.name, mark.attrs)).sort();
    if (!node.isText && !wraps) {
      runs.push([JSON.stringify([lookOf(node.type.name, node.attrs), looks]), ""]);
      return;
    }
    const literal = block.type.spec.code || marks.some((mark) => mark.type.spec.code);
    // `**bold **text` and `**bold** text` look the same.
    const [, start = "", body = "", end = ""] = literal
      ? ["", "", text]
      : (/^(\s*)(.*?)(\s*)$/s.exec(text) ?? []);
    push(PLAIN_TEXT, start);
    push(JSON.stringify(["text", looks]), body);
    push(PLAIN_TEXT, end);
  });
  const last = runs.at(-1);
  if (last?.[0] === PLAIN_TEXT && !block.type.spec.code) {
    last[1] = last[1].trimEnd();
    if (last[1] === "") runs.pop();
  }
  return runs;
}

const isEmptyCell = (node: Node) =>
  (node.type.name === "table_cell" || node.type.name === "table_header") && !node.textContent;

/** A row may leave out the empty cells at its end. */
function writtenChildren(node: Node): readonly Node[] {
  const children = node.content.content;
  return children.slice(0, children.findLastIndex((child) => !isEmptyCell(child)) + 1);
}

/** Whether two blocks parsed from Markdown say the same, however each was written. */
export function sameContent(left: Node, right: Node): boolean {
  if (left === right) return true;
  if (lookOf(left.type.name, left.attrs) !== lookOf(right.type.name, right.attrs)) return false;
  if (left.isTextblock) return JSON.stringify(textRuns(left)) === JSON.stringify(textRuns(right));
  const [ours, theirs] = [writtenChildren(left), writtenChildren(right)];
  return (
    ours.length === theirs.length &&
    ours.every((child, index) => sameContent(child, theirs[index]!))
  );
}
