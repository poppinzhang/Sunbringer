import type { Node } from "@milkdown/prose/model";
import { Selection, TextSelection } from "@milkdown/prose/state";
import {
  SOURCE_BLOCK,
  SOURCE_MARK,
  type SourceKind,
} from "@t3tools/client-runtime/markdown-editor/source-ranges";

import type { BlockRange } from "~/lib/changedBlocks";

/** Source text in the document that the editor can show as what it renders to. */
export interface SourceRange {
  readonly kind: SourceKind | "mermaid" | "alert";
  readonly source: string;
  /** Where the source text starts and ends. */
  readonly from: number;
  readonly to: number;
  readonly block: boolean;
  /** Whether nothing else is in the same paragraph. */
  readonly alone: boolean;
  /** The address of a link around it. */
  readonly href: string | null;
}

const VOID_TAGS = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
const TAG = /<(\/?)([a-z][a-z0-9-]*)\b[^>]*?(\/?)>/gi;
const DRAWN_TAGS = /<(?:audio|br|hr|img|input|picture|svg|video)\b/i;

/**
 * Whether HTML shows something by itself. A block can hold half an element, such as `<details>` with
 * Markdown up to a later `</details>`, and comments and anchors show nothing at all.
 */
export function rendersAlone(html: string): boolean {
  const markup = html.replace(/<!--[\s\S]*?-->/g, "");
  const open: string[] = [];
  for (const [, closing, name = "", selfClosing] of markup.matchAll(TAG)) {
    const tag = name.toLowerCase();
    if (VOID_TAGS.has(tag) || selfClosing) continue;
    if (!closing) open.push(tag);
    else if (open.pop() !== tag) return false;
  }
  return (
    open.length === 0 && (DRAWN_TAGS.test(markup) || markup.replace(/<[^>]*>/g, "").trim() !== "")
  );
}

function isMermaidBlock(node: Node): boolean {
  return (
    node.type.name === "code_block" &&
    String(node.attrs.language).toLowerCase() === "mermaid" &&
    node.textContent.trim() !== ""
  );
}

const ALERT_MARKER = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;

/** The `[!NOTE]` that makes a quote a GitHub alert: it stands alone on the first line. */
function alertMarkerOf(quote: Node, position: number): SourceRange | null {
  const paragraph = quote.firstChild;
  const marker = paragraph?.type.name === "paragraph" ? paragraph.firstChild : null;
  if (!marker?.isText || marker.marks.length > 0 || !ALERT_MARKER.test(marker.text!)) return null;
  const following = paragraph!.maybeChild(1);
  if (following && following.type.name !== "hardbreak") return null;
  const from = position + 2;
  return {
    kind: "alert",
    source: marker.text!.trim(),
    from,
    to: from + marker.nodeSize,
    block: false,
    alone: false,
    href: null,
  };
}

/** The source ranges between two positions, both on the edge of a block. */
export function sourceRangesIn(doc: Node, from: number, to: number): SourceRange[] {
  const found: SourceRange[] = [];
  doc.nodesBetween(from, to, (node, position, parent) => {
    if (node.type.name === "blockquote") {
      const marker = alertMarkerOf(node, position);
      if (marker) found.push(marker);
      return true;
    }
    const block = node.type.name === SOURCE_BLOCK || isMermaidBlock(node);
    if (block) {
      found.push({
        kind: node.type.name === SOURCE_BLOCK ? (node.attrs.kind as SourceKind) : "mermaid",
        source: node.textContent,
        from: position + 1,
        to: position + node.nodeSize - 1,
        block,
        alone: true,
        href: null,
      });
      return false;
    }
    const mark = node.marks.find(({ type }) => type.name === SOURCE_MARK);
    if (mark && node.text) {
      const link = node.marks.find(({ type }) => type.name === "link");
      found.push({
        kind: mark.attrs.kind as SourceKind,
        source: node.text,
        from: position,
        to: position + node.nodeSize,
        block,
        alone: parent?.childCount === 1,
        href: link ? String(link.attrs.href) : null,
      });
    }
    return true;
  });
  return found;
}

/** The top-level block around a position, or null between two of them. */
export function blockAround(doc: Node, position: number): BlockRange | null {
  const $position = doc.resolve(position);
  return $position.depth === 0 ? null : { from: $position.before(1), to: $position.after(1) };
}

/** The source range that holds everything from one position to the other. */
export function sourceRangeAround(doc: Node, from: number, to: number): SourceRange | null {
  const block = blockAround(doc, from);
  if (!block || to > block.to) return null;
  return (
    sourceRangesIn(doc, block.from, block.to).find(
      (range) => from >= range.from && to <= range.to,
    ) ?? null
  );
}

function imagePreview({ source, alone, href }: SourceRange, definitions: string): string {
  const address = href?.replace(/[<>\\\n]/g, encodeURIComponent);
  const image = address === undefined ? source : `[${source}](<${address}>)`;
  // Alone, an image holds a large place while it loads. The invisible space says it is not.
  const placed = alone ? image : `${image}&#8203;`;
  // `![alt][id]` only finds its image next to the definition of `id`.
  return source.includes("](") ? placed : `${placed}\n\n${definitions}`;
}

/** Whether the caret can only get into this block on purpose, because just its preview shows. */
export const hidesSource = (node: Node) =>
  isMermaidBlock(node) || (node.type.name === SOURCE_BLOCK && node.attrs.kind !== "definition");

/** Where a caret goes that nobody placed: into the next text that shows no source for it. */
export function quietCaret(doc: Node, start: number): Selection {
  let found: number | null = null;
  doc.nodesBetween(start, doc.content.size, (node, position) => {
    if (found !== null || !node.isTextblock) return found === null;
    const opensWithSource =
      node.firstChild?.marks.some(({ type }) => type.name === SOURCE_MARK) === true ||
      (node.firstChild?.isText === true && ALERT_MARKER.test(node.firstChild.text!));
    if (position >= start && !hidesSource(node) && !opensWithSource) found = position + 1;
    return false;
  });
  return found === null ? Selection.near(doc.resolve(start)) : TextSelection.create(doc, found);
}

/** The Markdown that shows a range rendered, or null for one that only shows its source. */
export function previewMarkdown(range: SourceRange, definitions: string): string | null {
  const { kind, source } = range;
  if (source.trim() === "") return null;
  switch (kind) {
    case "html":
      return rendersAlone(source) ? source : null;
    case "image":
      return imagePreview(range, definitions);
    case "math":
      return source;
    case "mermaid":
      return `\`\`\`\`mermaid\n${source}\n\`\`\`\``;
    case "alert":
      return source;
    case "address":
    case "definition":
      return null;
  }
}

export function definitionsOf(doc: Node): string {
  const definitions: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === SOURCE_BLOCK && node.attrs.kind === "definition") {
      definitions.push(node.textContent);
    }
    return !node.isTextblock;
  });
  return definitions.join("\n");
}

/** Where a bare address leads, spelled out as a browser needs it. */
export function addressHref(source: string): string {
  const address = source.replace(/^<|>$/g, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return address;
  return address.includes("@") ? `mailto:${address}` : `http://${address}`;
}

/** `note` for `[!NOTE]`. */
export const alertKind = (marker: string) => marker.replace(/[^a-z]/gi, "").toLowerCase();
