import type { Node } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type { Decoration, DecorationSet } from "@tiptap/pm/view";

/** Whole top-level blocks, from the start of the first one to the end of the last. */
export interface BlockRange {
  readonly from: number;
  readonly to: number;
}

/** The top-level blocks a transaction changed, so nobody has to look through all of a long text. */
export function changedBlocks({
  before,
  doc,
  docChanged,
  mapping,
}: Transaction): BlockRange | null {
  if (!docChanged) return null;
  let first = Infinity;
  let last = -Infinity;
  for (const [index, map] of mapping.maps.entries()) {
    const later = mapping.slice(index + 1);
    map.forEach((_from, _to, from, to) => {
      first = Math.min(first, later.map(from, -1));
      last = Math.max(last, later.map(to, 1));
    });
  }
  // A changed attribute moves nothing, but it makes another node.
  const shared = Math.min(before.childCount, doc.childCount);
  let from = 0;
  let same = 0;
  for (; same < shared; same += 1) {
    const block = doc.child(same);
    if (block !== before.child(same) || from + block.nodeSize > first) break;
    from += block.nodeSize;
  }
  let to = doc.content.size;
  for (let end = 1; end <= shared - same; end += 1) {
    const block = doc.child(doc.childCount - end);
    if (block !== before.child(before.childCount - end) || to - block.nodeSize < last) break;
    to -= block.nodeSize;
  }
  return { from, to };
}

/**
 * Gives some blocks new decorations and leaves the others alone. ProseMirror builds a whole set in
 * a time that grows with the square of the text, which would be felt at every key.
 */
export function redecorate(
  set: DecorationSet,
  doc: Node,
  { from, to }: BlockRange,
  decorations: Decoration[],
): DecorationSet {
  const old = set.find(from, to).filter((decoration) => {
    // A widget on the edge of two blocks belongs to the one it follows.
    const isWidget = decoration.from === decoration.to;
    return decoration.to > from && (decoration.from < to || isWidget);
  });
  return set.remove(old).add(doc, decorations);
}
