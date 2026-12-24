import type { Node } from "@milkdown/prose/model";
import type { MarkdownNode } from "@milkdown/transformer";

import type { LoadedMarkdown } from "./codec.ts";

const lineOf = (node: MarkdownNode) => node.position?.start.line ?? 1;

// The schema puts an empty paragraph before the list in `- 1. Item`, which the tree does not have.
const addedChildren = (node: Node, tree: MarkdownNode) =>
  node.type.name === "list_item" && node.childCount > (tree.children?.length ?? 0) ? 1 : 0;

/** Fenced text starts a line below its block. Indented code has no fence. */
function linesBeforeText(source: string, block: Node, tree: MarkdownNode): number {
  if (block.type.name === "frontmatter") return 1;
  const start = tree.position?.start.offset ?? 0;
  return block.type.name === "code_block" && /^(?:```|~~~)/.test(source.slice(start, start + 3))
    ? 1
    : 0;
}

/** The tree has a cell's text in the cell itself, where the document has a paragraph. */
const isCell = (node: Node) => node.type.name === "table_cell" || node.type.name === "table_header";

const breaksLine = (node: Node) => node.type.name === "hardbreak";

function lineBreaksBefore(block: Node, offset: number): number {
  let lines = 0;
  block.nodesBetween(0, offset, (node, position) => {
    if (breaksLine(node)) lines += 1;
    else if (node.isText) lines += node.text!.slice(0, offset - position).split("\n").length - 1;
  });
  return lines;
}

/** The source line, counted from 1, that holds a position of the loaded document. */
export function lineAtPosition({ source, doc, tree }: LoadedMarkdown, position: number): number {
  const $position = doc.resolve(position);
  let node = tree;
  for (let depth = 0; depth < $position.depth; depth += 1) {
    const parent = $position.node(depth);
    const child =
      node.children?.[Math.max(0, $position.index(depth) - addedChildren(parent, node))];
    if (!child || isCell(parent)) break;
    node = child;
  }
  const block = $position.parent;
  if (!block.isTextblock) {
    const child = node.children?.[Math.min($position.index(), (node.children?.length ?? 1) - 1)];
    return lineOf(child ?? node);
  }
  return (
    lineOf(node) +
    linesBeforeText(source, block, node) +
    lineBreaksBefore(block, $position.parentOffset)
  );
}

/** The position in the loaded document of the text on a source line, counted from 1. */
export function positionAtLine({ source, doc, tree }: LoadedMarkdown, line: number): number {
  let node = doc;
  let branch = tree;
  let position = 0;
  while (!node.isTextblock && !node.isLeaf) {
    const children = isCell(node) ? [] : (branch.children ?? []);
    const reached = children.findLast((child) => lineOf(child) <= line) ?? children[0];
    // The cells of a row share its line.
    const found = children.findIndex((child) => reached && lineOf(child) === lineOf(reached));
    const index = Math.min(node.childCount - 1, Math.max(0, found) + addedChildren(node, branch));
    for (let before = 0; before < index; before += 1) position += node.child(before).nodeSize;
    node = node.child(index);
    branch = children[found] ?? branch;
    position += node.isLeaf ? 0 : 1;
  }
  let lines = line - lineOf(branch) - linesBeforeText(source, node, branch);
  let offset = 0;
  node.descendants((child, start) => {
    if (lines <= 0) return false;
    if (breaksLine(child)) {
      lines -= 1;
      offset = start + 1;
    }
    for (let at = child.text?.indexOf("\n") ?? -1; at >= 0 && lines > 0;) {
      lines -= 1;
      offset = start + at + 1;
      at = child.text!.indexOf("\n", at + 1);
    }
    return true;
  });
  return position + offset;
}
