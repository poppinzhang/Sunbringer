import { commandsCtx, parserCtx } from "@milkdown/core";
import type { Ctx, MilkdownPlugin } from "@milkdown/ctx";
import { linkSchema, sanitizeLinkHref } from "@milkdown/preset-commonmark";
import { addRowAfterCommand } from "@milkdown/preset-gfm";
import { setBlockType } from "@milkdown/prose/commands";
import { dropCursor } from "@milkdown/prose/dropcursor";
import { gapCursor } from "@milkdown/prose/gapcursor";
import { redo, undo } from "@milkdown/prose/history";
import { InputRule } from "@milkdown/prose/inputrules";
import { Fragment, type Node, type Schema, Slice } from "@milkdown/prose/model";
import {
  type Command,
  type EditorState,
  Plugin,
  Selection,
  TextSelection,
} from "@milkdown/prose/state";
import { goToNextCell, isInTable, selectedRect } from "@milkdown/prose/tables";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/prose/view";
import { $inputRule, $prose, $shortcut } from "@milkdown/utils";
import {
  indentCodeBlock,
  indentedNewlineInCodeBlock,
} from "@t3tools/client-runtime/composer-editor/code-block";
import { SOURCE_BLOCK, SOURCE_MARK } from "@t3tools/client-runtime/markdown-editor/source-ranges";

import { addressHref, hidesSource, quietCaret, sourceRangeAround } from "./sourceRanges.logic";

// An address can hold pairs of parentheses, so the first closing one need not end the link.
const LINK = /(?<!!)\[((?:[^[\]\\]|\\.)+)\]\(((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\)$/;
const IMAGE = /!\[[^[\]]*\]\((?:[^\s()]|\([^\s()]*\))+(?:\s+"[^"]*")?\)$/;
const ADDRESS = /(?:^|[\s(])((?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,:;!?'")\]])[ \t]$/;
const FORMULA = /(?<![\\$\w])\$(?![\s$])(?:[^$\\\n]|\\.)*?[^\s$\\]\$$/;
const FORMULA_BLOCK = /^\$\$\s$/;
const TABLE_ROW = /^\|(?:[^|]+\|){2,}\s*$/;
const WEB_ADDRESS = /^https?:\/\/\S+$/;

const sourceMark = (schema: Schema, kind: string) => schema.marks[SOURCE_MARK]!.create({ kind });

/** Typed text that is source by itself: it only needs to be known as such. */
const sourceRule = (pattern: RegExp, kind: string, start: (match: RegExpMatchArray) => number) =>
  $inputRule(
    () =>
      new InputRule(
        pattern,
        (state, match, from, to) => {
          const typed = match[0].at(-1)!;
          const mark = sourceMark(state.schema, kind);
          const end = kind === "address" ? to : to + typed.length;
          return state.tr
            .insertText(typed, to)
            .addMark(from + start(match), end, mark)
            .removeStoredMark(mark.type);
        },
        { inCodeMark: false },
      ),
  );

const linkRule = $inputRule(
  (ctx) =>
    new InputRule(
      LINK,
      (state, [, label = "", address, title], from, to) => {
        const href = sanitizeLinkHref(address);
        if (!href) return null;
        const link = linkSchema.type(ctx).create({ href, title: title ?? null });
        return state.tr
          .delete(from + 1 + label.length, to)
          .delete(from, from + 1)
          .addMark(from, from + label.length, link)
          .removeStoredMark(link.type);
      },
      { inCodeMark: false },
    ),
);

const formulaBlockRule = $inputRule(
  () =>
    new InputRule(FORMULA_BLOCK, (state, _match, from) => {
      const $from = state.doc.resolve(from);
      const block = state.schema.nodes[SOURCE_BLOCK]!;
      if (!$from.node(-1).canReplaceWith($from.index(-1), $from.indexAfter(-1), block)) return null;
      const formula = block.create({ kind: "math" }, state.schema.text("$$\n\n$$"));
      const tr = state.tr.replaceWith($from.before(), $from.after(), formula);
      return tr.setSelection(TextSelection.create(tr.doc, $from.before() + 1 + "$$\n".length));
    }),
);

function moveToCellBelow(ctx: Ctx): Command {
  return (state, dispatch, view) => {
    if (!isInTable(state) || !view) return false;
    if (!dispatch) return true;
    if (selectedRect(state).bottom >= selectedRect(state).map.height) {
      ctx.get(commandsCtx).call(addRowAfterCommand.key);
    }
    const { map, tableStart, left, bottom } = selectedRect(view.state);
    const cell = tableStart + map.map[bottom * map.width + left]!;
    const selection = Selection.near(view.state.doc.resolve(cell + 1), 1);
    view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
    return true;
  };
}

function moveToNextCell(ctx: Ctx): Command {
  return (state, dispatch, view) => {
    if (!isInTable(state) || !view) return false;
    if (goToNextCell(1)(state, dispatch)) return true;
    if (!dispatch) return true;
    ctx.get(commandsCtx).call(addRowAfterCommand.key);
    return goToNextCell(1)(view.state, view.dispatch);
  };
}

/** A table row holds one line of Markdown, so a line break in a cell is written as a tag. */
const breakLineInCell: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const lineBreak = state.schema.text("<br>", [sourceMark(state.schema, "html")]);
  dispatch?.(state.tr.replaceSelectionWith(lineBreak, false).scrollIntoView());
  return true;
};

/** `| Name | Size |` and Enter start a table with these columns. */
const startTable: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  const { nodes } = state.schema;
  const paragraph = $from.parent;
  if (!empty || paragraph.type.name !== "paragraph" || !TABLE_ROW.test(paragraph.textContent)) {
    return false;
  }
  if ($from.parentOffset !== paragraph.content.size) return false;
  const parent = $from.node(-1);
  const index = $from.index(-1);
  if (!parent.canReplaceWith(index, index + 1, nodes.table!)) return false;
  const titles = paragraph.textContent.trim().slice(1, -1).split("|");
  const cell = (type: string, text: string) => {
    const content = text.trim() === "" ? null : state.schema.text(text.trim());
    return nodes[type]!.create({ alignment: null }, nodes.paragraph!.create(null, content));
  };
  const table = nodes.table!.create(null, [
    nodes.table_header_row!.create(
      null,
      titles.map((title) => cell("table_header", title)),
    ),
    nodes.table_row!.create(
      null,
      titles.map(() => cell("table_cell", "")),
    ),
  ]);
  if (dispatch) {
    const tr = state.tr.replaceWith($from.before(), $from.after(), table);
    const body = $from.before() + 1 + table.firstChild!.nodeSize;
    dispatch(tr.setSelection(Selection.near(tr.doc.resolve(body), 1)).scrollIntoView());
  }
  return true;
};

/** Moves the caret into a block that hides its source, which the browser would step over. */
function enterSource(direction: 1 | -1, key: "left" | "right" | "up" | "down"): Command {
  return (state, dispatch, view) => {
    const { $head, empty } = state.selection;
    if (!empty || $head.depth === 0 || view?.endOfTextblock(key) !== true) return false;
    const edge = state.doc.resolve(direction < 0 ? $head.before() : $head.after());
    const target = Selection.findFrom(edge, direction, true);
    if (!target || !hidesSource(target.$head.parent)) return false;
    dispatch?.(state.tr.setSelection(target).scrollIntoView());
    return true;
  };
}

/** Backspace in an empty code block leaves a paragraph. */
const leaveEmptyCode: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.type.spec.code || $from.parent.content.size > 0) return false;
  if ($from.parent.type.name === "frontmatter") return false;
  return setBlockType(state.schema.nodes.paragraph!)(state, dispatch);
};

// Ahead of the presets, whose keys know nothing about tables that grow or hidden source.
const PRIORITY = 200;

const keys = $shortcut((ctx) =>
  Object.fromEntries(
    (
      [
        ["Enter", startTable],
        ["Enter", moveToCellBelow(ctx)],
        ["Enter", indentedNewlineInCodeBlock],
        ["Shift-Enter", breakLineInCell],
        ["Tab", moveToNextCell(ctx)],
        ["Tab", (state, dispatch) => indentCodeBlock(state, "in", dispatch)],
        ["Shift-Tab", goToNextCell(-1)],
        ["Shift-Tab", (state, dispatch) => indentCodeBlock(state, "out", dispatch)],
        ["ArrowUp", enterSource(-1, "up")],
        ["ArrowLeft", enterSource(-1, "left")],
        ["ArrowDown", enterSource(1, "down")],
        ["ArrowRight", enterSource(1, "right")],
        ["Backspace", leaveEmptyCode],
        ...["", "Shift-", "Alt-", "Mod-"].flatMap((modifier): [string, Command][] => [
          [`${modifier}Backspace`, enterSource(-1, "left")],
          [`${modifier}Delete`, enterSource(1, "right")],
        ]),
      ] satisfies [string, Command][]
    ).map(([key, command], index) => [
      `${key}:${index}`,
      { key, onRun: () => command, priority: PRIORITY },
    ]),
  ),
);

const isModified = (event: MouseEvent) => event.metaKey || event.ctrlKey;

/** The address of a link or a bare address under the pointer. */
function addressAt(view: EditorView, target: EventTarget | null): string | null {
  const element = target as Element | null;
  const link = element?.closest?.("a[href]");
  if (link && view.dom.contains(link)) return link.getAttribute("href");
  if (!element?.closest?.(".markdown-address")) return null;
  const position = view.posAtDOM(element, 0);
  const range = sourceRangeAround(view.state.doc, position, position);
  return range ? addressHref(range.source) : null;
}

const pointer = (onOpenLink: (href: string) => void) =>
  $prose(
    () =>
      new Plugin({
        props: {
          handleClick(view, _position, event) {
            const href = isModified(event) ? addressAt(view, event.target) : null;
            if (href) onOpenLink(href);
            return href !== null;
          },
          handleDOMEvents: {
            click(view, event) {
              // The app opens links. The browser would leave the page for a relative one.
              if (addressAt(view, event.target) !== null) event.preventDefault();
              return false;
            },
            auxclick(view, event) {
              const href = event.button === 1 ? addressAt(view, event.target) : null;
              if (!href) return false;
              event.preventDefault();
              onOpenLink(href);
              return true;
            },
          },
        },
      }),
  );

const isParagraph = (node: Node | null) => node?.type.name === "paragraph";

/** Pasted Markdown where the preset would lose some of it, or null where it does well. */
function markdownToPaste(ctx: Ctx, state: EditorState, text: string): Slice | null {
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) return null;
  const { content, childCount, firstChild, lastChild } = ctx.get(parserCtx)(text);
  if (childCount === 1 && isParagraph(firstChild)) {
    // Markdown drops the spaces around a paragraph, but not the person who copied a part of a line.
    const [, before = "", after = ""] = /^([ \t]*).*?([ \t]*)$/s.exec(text) ?? [];
    const space = (spaces: string) => (spaces ? [state.schema.text(spaces)] : []);
    const around = state.storedMarks ?? $from.marks();
    const pasted = [...space(before), ...firstChild!.content.content, ...space(after)].map((node) =>
      node.mark(around.reduce((marks, mark) => mark.addToSet(marks), node.marks)),
    );
    return new Slice(Fragment.from(pasted), 0, 0);
  }
  // Joined to the text at the caret, the first item of a pasted list would lose its bullet.
  if ($from.depth > 1 || (isParagraph(firstChild) && isParagraph(lastChild))) return null;
  return new Slice(content, isParagraph(firstChild) ? 1 : 0, isParagraph(lastChild) ? 1 : 0);
}

const paste = $prose(
  (ctx) =>
    new Plugin({
      props: {
        handlePaste(view, event) {
          const data = event.clipboardData;
          const text = data?.getData("text/plain") ?? "";
          const { state } = view;
          const { $from, $to, empty, from, to } = state.selection;
          if (text === "") return false;
          // In source text, Markdown is just characters.
          if ($from.marks().some(({ type }) => type.name === SOURCE_MARK)) {
            const line = text.replace(/\r?\n\s*$/, "").replace(/\s*\r?\n\s*/g, " ");
            view.dispatch(state.tr.insertText(line).scrollIntoView());
            return true;
          }
          const link = linkSchema.type(ctx);
          const linkable =
            !empty && $from.sameParent($to) && $from.parent.type.allowsMarkType(link);
          if (linkable && WEB_ADDRESS.test(text.trim())) {
            const mark = link.create({ href: text.trim(), title: null });
            view.dispatch(state.tr.removeMark(from, to, link).addMark(from, to, mark));
            return true;
          }
          const isOnlyText = data?.types.every((type) => type === "text/plain") === true;
          const slice = isOnlyText ? markdownToPaste(ctx, state, text) : null;
          if (!slice) return false;
          view.dispatch(state.tr.replaceSelection(slice).scrollIntoView());
          return true;
        },
      },
    }),
);

/** Text can always go on below the last block, also below a table or a picture. */
const roomBelow = $prose(
  () =>
    new Plugin({
      appendTransaction(_transactions, _before, { doc, schema, tr }) {
        const last = doc.lastChild;
        if (last?.type.name === "paragraph" || last?.type.name === "heading") return null;
        return tr
          .insert(doc.content.size, schema.nodes.paragraph!.create())
          .setMeta("addToHistory", false);
      },
    }),
);

const placeholder = (text: string) =>
  $prose(
    () =>
      new Plugin({
        props: {
          decorations({ doc }) {
            const only: Node | null = doc.childCount === 1 ? doc.firstChild : null;
            if (only?.type.name !== "paragraph" || only.content.size > 0) return null;
            const attrs = { class: "markdown-placeholder", "data-placeholder": text };
            return DecorationSet.create(doc, [Decoration.node(0, only.nodeSize, attrs)]);
          },
        },
      }),
  );

/** Moves a caret that nobody placed to where the reader is, so typing does not jump to the top. */
export function placeCaretInView(view: EditorView, scroller: HTMLElement) {
  const box = view.dom.getBoundingClientRect();
  const { top } = scroller.getBoundingClientRect();
  if (box.top >= top) return;
  const found = view.posAtCoords({ left: box.left + box.width / 2, top: top + 24 });
  if (!found) return;
  const { tr, doc } = view.state;
  view.dispatch(tr.setSelection(quietCaret(doc, found.pos)));
}

const firstCaret = (scroller: HTMLElement) =>
  $prose(() => {
    let placed = false;
    return new Plugin({
      props: {
        handleDOMEvents: {
          mousedown() {
            placed = true;
            return false;
          },
          focus(view) {
            if (!placed) placeCaretInView(view, scroller);
            placed = true;
            return false;
          },
        },
      },
    });
  });

/**
 * Chromium keeps one undo stack for all fields of a page. Undoing past the edits of another one
 * would change this document behind the editor's own history.
 */
function takeUndo(view: EditorView, { inputType }: InputEvent): boolean {
  if (inputType !== "historyUndo" && inputType !== "historyRedo") return false;
  const command = inputType === "historyUndo" ? undo : redo;
  if (view.hasFocus()) command(view.state, view.dispatch);
  return true;
}

/**
 * The browser joins two blocks by deleting all that is between them, and with it the source it
 * cannot see. It gets to do so when a key comes before the news of where the caret went.
 */
function takeJoin(view: EditorView, event: InputEvent): boolean {
  const direction = /^delete.*(Backward|Forward)$/.exec(event.inputType)?.[1];
  const caret = view.dom.ownerDocument.getSelection();
  const [range] = event.getTargetRanges();
  if (!direction || !range || !caret?.focusNode || !caret.isCollapsed) return false;
  const { doc, tr } = view.state;
  const resolve = (node: globalThis.Node, offset: number) =>
    doc.resolve(view.posAtDOM(node, offset));
  const $from = resolve(range.startContainer, range.startOffset);
  const $to = resolve(range.endContainer, range.endOffset);
  if ($from.sameParent($to) && $from.parent.isTextblock) return false;
  view.dispatch(tr.setSelection(Selection.near(resolve(caret.focusNode, caret.focusOffset))));
  const key = direction === "Backward" ? "Backspace" : "Delete";
  view.someProp("handleKeyDown", (handle) => handle(view, new KeyboardEvent("keydown", { key })));
  return true;
}

const nativeEdits = $prose(
  () =>
    new Plugin({
      props: {
        handleDOMEvents: {
          beforeinput(view, event) {
            if (!takeUndo(view, event) && !takeJoin(view, event)) return false;
            event.preventDefault();
            return true;
          },
        },
      },
    }),
);

/** Keys that ProseMirror leaves alone. It would take every Escape, and close nothing with it. */
const passedKeys = (isAppShortcut: (event: KeyboardEvent) => boolean) =>
  $prose(
    () =>
      new Plugin({
        props: {
          handleDOMEvents: {
            keydown: (view, event) =>
              !view.composing && (event.key === "Escape" || isAppShortcut(event)),
          },
        },
      }),
  );

export interface EditingOptions {
  /** What scrolls the document. */
  readonly scroller: HTMLElement;
  readonly math: boolean;
  readonly placeholder: string;
  readonly onOpenLink: (href: string) => void;
  /** Whether a key is bound to a command of the app, which then wins over formatting. */
  readonly isAppShortcut: (event: KeyboardEvent) => boolean;
}

/** What typing, keys, pasting and clicking do beyond the Markdown presets. */
export function editingPlugins(options: EditingOptions): MilkdownPlugin[] {
  return [
    linkRule,
    sourceRule(IMAGE, "image", () => 0),
    sourceRule(ADDRESS, "address", (match) => match[0].indexOf(match[1]!)),
    ...(options.math ? [sourceRule(FORMULA, "math", () => 0), formulaBlockRule] : []),
    keys,
    pointer(options.onOpenLink),
    paste,
    roomBelow,
    placeholder(options.placeholder),
    firstCaret(options.scroller),
    nativeEdits,
    passedKeys(options.isAppShortcut),
    $prose(() => gapCursor()),
    $prose(() => dropCursor({ class: "markdown-drop-cursor", color: false })),
  ];
}
