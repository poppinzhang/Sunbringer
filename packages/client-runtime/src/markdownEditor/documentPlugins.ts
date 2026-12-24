import { remarkStringifyOptionsCtx } from "@milkdown/core";
import type { MilkdownPlugin } from "@milkdown/ctx";
import { frontmatter } from "@milkdown/plugin-frontmatter";
import {
  commonmark,
  remarkCjkFriendlyPlugin,
  remarkHtmlTransformer,
  remarkInlineLinkPlugin,
  remarkPreserveEmptyLinePlugin,
  syncHeadingIdPlugin,
} from "@milkdown/preset-commonmark";
import { extendListItemSchemaForTask, gfm } from "@milkdown/preset-gfm";
import type { RemarkPluginRaw } from "@milkdown/transformer";
import { $ctx, $remark, withoutGroups } from "@milkdown/utils";
import remarkMath from "remark-math";
import type { Data } from "unified";
import type { Table } from "mdast";

import { remarkSourceRanges, sourceBlockSchema, sourceMarkSchema } from "./sourceRanges.ts";

type PrintExtension = NonNullable<Data["toMarkdownExtensions"]>[number];
type Printer = NonNullable<NonNullable<PrintExtension["handlers"]>["table"]>;

const DELIMITERS: Record<string, string> = { left: ":--", center: ":-:", right: "--:" };

const printCompactTable: Printer = (table: Table, _parent, state, info) => {
  const exit = state.enter("table");
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const [header = [], ...rows] = table.children.map((row) =>
    row.children.map((cell) => state.handle(cell, row, state, info)),
  );
  exit();
  // A table only reads as one if its first row has a cell for every column.
  const columns = Array.from({ length: Math.max(header.length, ...rows.map((row) => row.length)) });
  return [
    columns.map((_, column) => header[column] ?? ""),
    columns.map((_, column) => DELIMITERS[table.align?.[column] ?? ""] ?? "---"),
    ...rows,
  ]
    .map(line)
    .join("\n");
};

const findTablePrinter = (extensions: readonly PrintExtension[]): Printer | undefined =>
  extensions.reduce<Printer | undefined>(
    (found, extension) =>
      extension.handlers?.table ?? findTablePrinter(extension.extensions ?? []) ?? found,
    undefined,
  );

/** Whether tables are printed without the padding that lines their columns up. */
export const compactTables = $ctx(false, "compactTables");

const remarkTableLayout = $remark(
  "remarkTableLayout",
  (ctx) =>
    function () {
      const extensions = (this.data().toMarkdownExtensions ??= []);
      const printAligned = findTablePrinter(extensions);
      extensions.push({
        handlers: {
          table: (...args) =>
            ctx.get(compactTables.key) || !printAligned
              ? printCompactTable(...args)
              : printAligned(...args),
        },
      });
    },
);

const remarkMathPlugin = $remark(
  "remarkMath",
  () => remarkMath as RemarkPluginRaw<{ singleDollarTextMath: boolean }>,
  { singleDollarTextMath: true },
);

/**
 * The schema puts an empty paragraph before the list in `- 1. Item`. Printed as one, it would leave
 * the marker alone on its line and the list outside the item.
 */
const listItemSchema = extendListItemSchemaForTask.extendSchema((previous) => (ctx) => {
  const schema = previous(ctx);
  return {
    ...schema,
    // An item of a new list has no blank line after it.
    attrs: { ...schema.attrs, spread: { default: false, validate: "boolean" } },
    toMarkdown: {
      match: schema.toMarkdown.match,
      runner: (state, node) => {
        const first = node.firstChild;
        const fillsItem =
          first?.type.name === "paragraph" &&
          first.content.size === 0 &&
          node.childCount > 1 &&
          node.child(1).type.name !== "paragraph";
        schema.toMarkdown.runner(
          state,
          fillsItem ? node.copy(node.content.cut(first.nodeSize)) : node,
        );
      },
    },
  };
});

const printStyle: MilkdownPlugin = (ctx) => {
  ctx.update(remarkStringifyOptionsCtx, (options) => ({
    ...options,
    bullet: "-" as const,
    rule: "-" as const,
    // Source text holds bare addresses, so a link that shows its own address was written as a link.
    resourceLink: true,
  }));
  return () => {};
};

const OMITTED = new Set<MilkdownPlugin>(
  [
    // Source ranges hold HTML and link definitions instead.
    remarkHtmlTransformer,
    remarkInlineLinkPlugin,
    // Writes `<br />` for an empty paragraph, which has no Markdown form.
    remarkPreserveEmptyLinePlugin,
    // Changes the document by itself, for ids nothing here reads.
    syncHeadingIdPlugin,
  ].flat(),
);

/** The Markdown both the file and the editor understand, without anything that needs a view. */
export function markdownDocumentPlugins(options: { readonly math: boolean }): MilkdownPlugin[] {
  return [
    ...withoutGroups(commonmark, "Html", "Image").filter((plugin) => !OMITTED.has(plugin)),
    ...gfm.filter((plugin) => !(extendListItemSchemaForTask as MilkdownPlugin[]).includes(plugin)),
    ...listItemSchema,
    ...frontmatter,
    ...remarkCjkFriendlyPlugin,
    ...(options.math ? remarkMathPlugin : []),
    printStyle,
    compactTables,
    ...remarkTableLayout,
    ...remarkSourceRanges,
    ...sourceBlockSchema,
    ...sourceMarkSchema,
  ];
}
