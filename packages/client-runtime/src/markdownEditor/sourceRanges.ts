import { $markSchema, $nodeSchema, $remark } from "@milkdown/utils";

/**
 * Markdown the editor shows but cannot edit in place: images, HTML, formulas, bare addresses and
 * link definitions. The document holds their source as plain text and writes it back unchanged. The
 * view draws the rendered result over that text while the caret is elsewhere.
 */
export type SourceKind = "image" | "html" | "math" | "address" | "definition";

export const SOURCE_BLOCK = "markdown_source_block";
export const SOURCE_MARK = "markdown_source";

interface Point {
  readonly offset?: number | undefined;
}

interface MarkdownAstNode {
  type: string;
  value?: string;
  children?: MarkdownAstNode[];
  position?: { readonly start: Point; readonly end: Point } | undefined;
  identifier?: string;
  url?: string;
  title?: string | null;
  kind?: SourceKind;
}

const INLINE_KINDS: Record<string, SourceKind> = {
  html: "html",
  inlineMath: "math",
  link: "address",
};
const BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const VOID_TAG = /^<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\b/i;
const OPEN_TAG = /^<([a-z][a-z0-9-]*)(?:\s[\s\S]*)?>$/i;

/** The node's own source. Inside a quote or a list, later lines also hold that block's prefix. */
function sourceOf(source: string, node: MarkdownAstNode, nested: boolean): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  // GFM finds some bare addresses in finished text, so those nodes have no place in the source.
  if (start === undefined || end === undefined)
    return node.value ?? node.children?.[0]?.value ?? "";
  const text = source.slice(start, end).replace(/\r\n?/g, "\n");
  return nested ? text.replace(/\n[ \t>]*/g, "\n") : text;
}

function mathBlockSource(source: string, node: MarkdownAstNode, nested: boolean): string {
  const text = sourceOf(source, node, false);
  if (!nested) return text;
  const fence = /^(?:\$+|\\\[)/.exec(text)?.[0] ?? "$$";
  return `${fence}\n${node.value ?? ""}\n${fence === "\\[" ? "\\]" : fence}`;
}

/** Joins `<kbd>`, its content and `</kbd>` into one node: apart, no tag renders as anything. */
function joinInlineHtml(children: readonly MarkdownAstNode[]): MarkdownAstNode[] {
  const joined: MarkdownAstNode[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index]!;
    joined.push(node);
    const value = node.type === "html" ? (node.value ?? "") : "";
    const tag = OPEN_TAG.exec(value)?.[1]?.toLowerCase();
    if (tag === undefined || value.endsWith("/>") || VOID_TAG.test(value)) continue;
    let depth = 1;
    let end = index;
    while (depth > 0 && ++end < children.length) {
      const next = children[end]!;
      if (next.type !== "html") continue;
      const other = (next.value ?? "").toLowerCase();
      if (other.startsWith(`</${tag}`)) depth -= 1;
      else if (OPEN_TAG.exec(other)?.[1] === tag && !other.endsWith("/>")) depth += 1;
    }
    const from = node.position?.start;
    const to = children[end]?.position?.end;
    if (depth > 0 || !from || !to) continue;
    joined[joined.length - 1] = { type: "html", position: { start: from, end: to } };
    index = end;
  }
  return joined;
}

const printSource = (node: MarkdownAstNode) => node.value ?? "";

function readSourceRanges(tree: unknown, file: { value: unknown }) {
  const source = String(file.value);
  const definitions = new Map<string, MarkdownAstNode>();
  const collect = (node: MarkdownAstNode) => {
    if (node.type === "definition" && node.identifier !== undefined) {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
    }
    node.children?.forEach(collect);
  };
  collect(tree as MarkdownAstNode);

  const block = (kind: SourceKind, value: string, node: MarkdownAstNode): MarkdownAstNode => ({
    type: "markdownSourceBlock",
    kind,
    value,
    position: node.position,
  });
  const visit = (parent: MarkdownAstNode, nested: boolean) => {
    if (!parent.children) return;
    const inBlock = BLOCK_PARENTS.has(parent.type);
    const within = nested || (inBlock && parent.type !== "root");
    const children = inBlock ? parent.children : joinInlineHtml(parent.children);
    parent.children = children.map((node) => {
      switch (node.type) {
        case "definition":
          return block("definition", sourceOf(source, node, within), node);
        case "math":
          return block("math", mathBlockSource(source, node, within), node);
        case "html":
          if (inBlock) return block("html", node.value ?? "", node);
          break;
        case "inlineCode":
          // A wrapped code span reads as one line.
          return { ...node, value: (node.value ?? "").replace(/\r\n?|\n/g, " ") };
        case "image":
        case "imageReference":
        case "inlineMath":
          break;
        case "link":
          // A link without text would leave nothing to see or to keep.
          if (node.children?.length && sourceOf(source, node, false).startsWith("[")) return node;
          break;
        case "linkReference": {
          const target = definitions.get(node.identifier ?? "");
          return { ...node, type: "link", url: target?.url ?? "", title: target?.title ?? null };
        }
        default:
          return node;
      }
      return {
        type: "markdownSourceText",
        kind: INLINE_KINDS[node.type] ?? "image",
        value: sourceOf(source, node, within),
        position: node.position,
      };
    });
    for (const child of parent.children) visit(child, within);
  };
  visit(tree as MarkdownAstNode, false);
}

export const remarkSourceRanges = $remark(
  "remarkSourceRanges",
  () =>
    function () {
      const data = this.data() as { toMarkdownExtensions?: unknown[] };
      (data.toMarkdownExtensions ??= []).push({
        handlers: { markdownSourceBlock: printSource, markdownSourceText: printSource },
      });
      return readSourceRanges;
    },
);

export const sourceBlockSchema = $nodeSchema(SOURCE_BLOCK, () => ({
  content: "text*",
  group: "block",
  marks: "",
  code: true,
  defining: true,
  isolating: true,
  attrs: { kind: { default: "html", validate: "string" } },
  parseDOM: [
    {
      tag: "pre[data-markdown-source]",
      priority: 60,
      preserveWhitespace: "full" as const,
      getAttrs: (dom: HTMLElement) => ({ kind: dom.dataset.markdownSource ?? "html" }),
    },
  ],
  toDOM: (node) => ["pre", { "data-markdown-source": node.attrs.kind }, ["code", 0]],
  parseMarkdown: {
    match: (node) => node.type === "markdownSourceBlock",
    runner: (state, node, type) => {
      state.openNode(type, { kind: node.kind as string });
      if (node.value) state.addText(node.value as string);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === SOURCE_BLOCK,
    runner: (state, node) => {
      state.addNode("markdownSourceBlock", undefined, node.textContent);
    },
  },
}));

export const sourceMarkSchema = $markSchema(SOURCE_MARK, () => ({
  attrs: { kind: { default: "html", validate: "string" } },
  // Innermost, so the marks around it are written around the source.
  priority: 100,
  code: true,
  inclusive: false,
  parseDOM: [
    {
      tag: "span[data-markdown-source]",
      preserveWhitespace: "full" as const,
      getAttrs: (dom: HTMLElement) => ({ kind: dom.dataset.markdownSource ?? "html" }),
    },
  ],
  toDOM: (mark) => ["span", { "data-markdown-source": mark.attrs.kind }, 0],
  parseMarkdown: {
    match: (node) => node.type === "markdownSourceText",
    runner: (state, node, type) => {
      state.openMark(type, { kind: node.kind as string });
      state.addText((node.value as string) || " ");
      state.closeMark(type);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === SOURCE_MARK,
    runner: (state, _mark, node) => {
      state.addNode("markdownSourceText", undefined, node.text ?? "");
      return true;
    },
  },
}));
