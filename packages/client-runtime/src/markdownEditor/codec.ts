import { parserCtx, schemaCtx, serializerCtx } from "@milkdown/core";
import type { Ctx } from "@milkdown/ctx";
import type { Node } from "@milkdown/prose/model";
import type { MarkdownNode } from "@milkdown/transformer";
import { parseMarkdown } from "@milkdown/utils";
import { diffArrays } from "diff";

import { compactTables } from "./documentPlugins.ts";
import { sameContent } from "./sameContent.ts";
import { planMarkdownMerge } from "./sourceMerge.ts";
import { SOURCE_BLOCK } from "./sourceRanges.ts";

interface LoadedBlock {
  readonly node: Node;
  readonly from: number;
  readonly to: number;
}

/** A Markdown text, the document it reads as, and where each top-level block stands in the text. */
export interface LoadedMarkdown {
  readonly source: string;
  readonly doc: Node;
  readonly blocks: readonly LoadedBlock[];
  readonly tree: MarkdownNode;
}

/** Blocks `from` up to `to` of the text gave way to children `start` up to `end` of the document. */
interface EditedRegion {
  readonly from: number;
  readonly to: number;
  readonly start: number;
  readonly end: number;
}

const BLANK_LINE = "\n\n";
// Parsed before a fragment, so a `---` that opens the fragment cannot open a frontmatter.
const GUARD = "x";
// A rule on the first line opens a frontmatter as soon as another one follows it.
const RULE_READ_AS_FRONTMATTER = /^---(?=[ \t]*\r?\n(?:[\s\S]*?\n)?---[ \t]*(?:\r?\n|$))/;
const ESCAPE = /\\(?=[!-/:-@[-`{-~])/g;
// Each step costs a parse of the edited blocks, so an odd document must not repeat it for long.
const MAX_DROPPED_STYLE = 4;
const MAX_SINGLE_ESCAPES = 16;
const MAX_WIDENED = 3;

/** It has no Markdown form; it is where the caret waits for text. */
const isEmptyParagraph = (node: Node) => node.type.name === "paragraph" && node.content.size === 0;

function editedRegions({ blocks }: LoadedMarkdown, doc: Node): EditedRegion[] {
  const regions: EditedRegion[] = [];
  const changes = diffArrays(
    blocks.map((block) => block.node),
    doc.content.content as Node[],
    { comparator: (left, right) => left === right || left.eq(right) },
  );
  let from = 0;
  let start = 0;
  let open: EditedRegion | null = null;
  for (const { value, added, removed } of changes) {
    if (!added && !removed) {
      open = null;
      from += value.length;
      start += value.length;
      continue;
    }
    const region: EditedRegion = {
      from: open?.from ?? from,
      to: (from += added ? 0 : value.length),
      start: open?.start ?? start,
      end: (start += removed ? 0 : value.length),
    };
    if (open) regions.pop();
    regions.push((open = region));
  }
  return regions;
}

/**
 * Padded columns end every row at the same place. Wide characters throw that count off, and such a
 * table is better off without padding that takes them for one column each.
 */
function hasUnpaddedTable(source: string): boolean {
  const lines = source.split(/\r?\n/);
  return lines.some((line, index) => {
    if (!/^[\s>|:-]*-[\s|:-]*$/.test(line) || !line.includes("|")) return false;
    const width = line.trimEnd().length;
    const row = lines[index + 1];
    return (
      lines[index - 1]?.trimEnd().length !== width ||
      (row?.includes("|") === true && row.trimEnd().length !== width)
    );
  });
}

/** What the text around a fragment defines. References only read as such where it is known. */
function definitionsOf(doc: Node): string[] {
  const definitions: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === SOURCE_BLOCK && node.attrs.kind === "definition") {
      definitions.push(node.textContent);
    } else if (node.type.name === "footnote_definition") {
      definitions.push(`[^${node.attrs.label}]: x`);
    }
    return !node.isTextblock;
  });
  return definitions;
}

/**
 * Reads Markdown into the editor's document and writes an edited document back. The serializer
 * prints whole blocks in its own style, so its output only says what the edit was. That edit is
 * carried over to the source, and the result is used if it parses to the same content.
 */
export function createMarkdownCodec(ctx: Ctx) {
  const schema = ctx.get(schemaCtx);
  const parse = ctx.get(parserCtx);
  const serialize = ctx.get(serializerCtx);
  // Most edits of a long session are still the same at the next save.
  let saved: {
    readonly loaded: LoadedMarkdown;
    readonly definitions: string;
    readonly regions: ReadonlyMap<
      string,
      { readonly added: readonly Node[]; readonly gap: string }
    >;
  } | null = null;

  const print = (nodes: readonly Node[], compact: boolean): string => {
    const written = nodes.filter((node) => !isEmptyParagraph(node));
    if (written.length === 0) return "";
    ctx.set(compactTables.key, compact);
    return serialize(schema.topNodeType.create(null, written)).replace(/\n$/, "");
  };

  /** Null when some of the text would be lost: no block of the document stands for it. */
  const load = (source: string): LoadedMarkdown | null => {
    const { doc, ast, blocks } = parseMarkdown(source)(ctx);
    if (ast === null || blocks === null) return null;
    const loaded: LoadedBlock[] = [];
    for (const [index, block] of blocks.entries()) {
      if (block === null) return null;
      loaded.push({ node: doc.child(index), from: block.from, to: block.to });
    }
    return { source, doc, blocks: loaded, tree: ast };
  };

  /**
   * Writes a region as the text from the block before it to the block after it. Null if no way to
   * write it reads right, unless `force` settles for what the serializer prints.
   */
  const createRegionWriter = (
    { source, blocks }: LoadedMarkdown,
    doc: Node,
    definitions: readonly string[],
  ) => {
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const withEol = (text: string) => text.replace(/\r?\n/g, eol);
    const read = (text: string, atStart: boolean): readonly Node[] => {
      const head = atStart ? [] : [GUARD];
      const parsed = parse([...head, text, ...definitions].join(BLANK_LINE));
      // The document adds an empty paragraph where it needs one, such as after a lone frontmatter.
      return parsed.content.content
        .slice(head.length, parsed.childCount - definitions.length)
        .filter((node) => !isEmptyParagraph(node));
    };

    return (region: EditedRegion, force: boolean): string | null => {
      const removed = blocks.slice(region.from, region.to);
      const [first, last] = [removed[0], removed.at(-1)];
      const [previous, next] = [blocks[region.from - 1], blocks[region.to]];
      const start = previous?.to ?? 0;
      const end = next?.from ?? source.length;
      const original = first && last ? source.slice(first.from, last.to) : "";
      const before = first ? source.slice(start, first.from) : "";
      const after = source.slice(last?.to ?? start, end);

      const compact = hasUnpaddedTable(original);
      const edited = print(doc.content.content.slice(region.start, region.end), compact);
      if (!first && edited === "") return after;

      // The blocks around the region are read with it: next to other text they may read differently.
      const startsDocument = previous === undefined || previous.from === 0;
      const lead = previous ? source.slice(previous.from, previous.to) : "";
      const tail = next ? source.slice(next.from, next.to) : "";
      const expected = [
        ...read(lead, startsDocument),
        ...read(edited, previous === undefined),
        ...read(tail, false),
      ];
      const readsRight = (gap: string): boolean => {
        const nodes = read(lead + gap + tail, startsDocument);
        return (
          nodes.length === expected.length &&
          nodes.every((node, index) => sameContent(node, expected[index]!))
        );
      };

      const blankLine = withEol(BLANK_LINE);
      const blank = [previous ? blankLine : "", next ? blankLine : after || eol] as const;
      let spacings: (readonly [string, string])[];
      if (!first) spacings = [[blank[0], previous && next ? after : blank[1]], blank];
      else if (edited !== "") spacings = [[before, after], blank];
      else if (previous && next)
        spacings = [
          ["", after],
          [before, ""],
          [blankLine, ""],
        ];
      else spacings = [["", previous ? after : next ? before : ""]];
      const fit = (body: string): string | null => {
        for (const [left, right] of spacings) {
          if (readsRight(left + body + right)) return left + body + right;
        }
        return null;
      };
      if (edited === "") return fit("") ?? (force ? blankLine : null);

      const plan = planMarkdownMerge(
        original,
        print(
          removed.map((block) => block.node),
          compact,
        ),
        edited,
      );
      // In a file that mixes line endings, only the lines the edit adds get the usual one.
      const mixed = eol !== "\n" && /[^\r]\n/.test(original);
      for (
        let dropped = 0;
        dropped <= Math.min(plan.styleChanges, MAX_DROPPED_STYLE);
        dropped += 1
      ) {
        for (const editFirst of [true, false]) {
          const merge = (needsEscape: (escape: number) => boolean) => {
            let escapes = 0;
            const merged = plan.merge({
              dropped,
              editFirst,
              rewriteAdded: (text) =>
                withEol(text.replace(ESCAPE, (escape) => (needsEscape(escapes++) ? escape : ""))),
            });
            return { gap: fit(mixed ? merged : withEol(merged)), escapes };
          };
          const plain = merge(() => false);
          if (plain.gap !== null) return plain.gap;
          let gap = plain.escapes > 0 ? merge(() => true).gap : null;
          if (gap === null) continue;
          // The serializer escapes whatever might be syntax. Keep the escapes that turn out to be,
          // from the end, so a pair that would read as emphasis is escaped where it opens.
          const needed = new Set(Array.from({ length: plain.escapes }, (_, escape) => escape));
          for (const escape of plain.escapes > MAX_SINGLE_ESCAPES ? [] : [...needed].reverse()) {
            needed.delete(escape);
            const shorter = merge((other) => needed.has(other)).gap;
            if (shorter === null) needed.add(escape);
            else gap = shorter;
          }
          return gap;
        }
      }
      const printed = withEol(edited);
      return fit(printed) ?? (force ? blank[0] + printed + blank[1] : null);
    };
  };

  const save = (loaded: LoadedMarkdown, doc: Node): string => {
    const { source, blocks } = loaded;
    const definitions = definitionsOf(doc);
    const context = definitions.join(BLANK_LINE);
    const known =
      saved?.loaded === loaded && saved.definitions === context ? saved.regions : undefined;
    const write = createRegionWriter(loaded, doc, definitions);
    const regions = new Map<string, { added: readonly Node[]; gap: string }>();
    const written: { region: EditedRegion; gap: string }[] = [];
    const waiting = editedRegions(loaded, doc);
    for (let region = waiting.shift(); region; region = waiting.shift()) {
      const key = `${region.from}:${region.to}`;
      const added = doc.content.content.slice(region.start, region.end);
      const before = known?.get(key);
      const unchanged =
        before?.added.length === added.length &&
        before.added.every((node, index) => node === added[index]);
      let gap = unchanged ? before.gap : write(region, false);
      if (gap !== null) regions.set(key, { added, gap });
      // Two blocks can read as one once they meet, such as two lists. Printed together, they get
      // the marks that keep them apart.
      for (let step = 0; gap === null && step < MAX_WIDENED; step += 1) {
        const back = Math.min(1, region.from);
        const ahead = Math.min(1, blocks.length - region.to);
        region = {
          from: region.from - back,
          to: region.to + ahead,
          start: region.start - back,
          end: region.end + ahead,
        };
        const last = written.at(-1)?.region;
        if (last && last.to >= region.from) {
          written.pop();
          region = { ...region, from: last.from, start: last.start };
        }
        const following = waiting[0];
        if (following && following.from <= region.to) {
          waiting.shift();
          region = { ...region, to: following.to, end: following.end };
        }
        gap = write(region, false);
      }
      written.push({ region, gap: gap ?? write(region, true) ?? "" });
    }
    saved = { loaded, definitions: context, regions };

    let output = "";
    let position = 0;
    for (const { region, gap } of written) {
      output += source.slice(position, blocks[region.from - 1]?.to ?? 0) + gap;
      position = blocks[region.to]?.from ?? source.length;
    }
    output += source.slice(position);
    return doc.firstChild?.type.name === "hr"
      ? output.replace(RULE_READ_AS_FRONTMATTER, "***")
      : output;
  };

  return { load, save };
}

export type MarkdownCodec = ReturnType<typeof createMarkdownCodec>;
