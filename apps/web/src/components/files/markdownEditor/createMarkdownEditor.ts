import {
  Editor,
  editorStateOptionsCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  nodeViewCtx,
  rootAttrsCtx,
  rootCtx,
} from "@milkdown/core";
import type { Ctx } from "@milkdown/ctx";
import { clipboard } from "@milkdown/plugin-clipboard";
import { history } from "@milkdown/plugin-history";
import {
  blockquoteKeymap,
  findLink,
  headingIdGenerator,
  linkSchema,
  type LinkInfo,
  listItemKeymap,
  sanitizeLinkHref,
} from "@milkdown/preset-commonmark";
import { tableKeymap, taskCheckboxPlugin } from "@milkdown/preset-gfm";
import type { Node } from "@milkdown/prose/model";
import { AllSelection, Plugin, PluginKey, Selection } from "@milkdown/prose/state";
import { findTable } from "@milkdown/prose/tables";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/prose/view";
import { $prose, setMarkdown } from "@milkdown/utils";
import {
  createMarkdownCodec,
  type LoadedMarkdown,
  type MarkdownCodec,
} from "@t3tools/client-runtime/markdown-editor/codec";
import { markdownDocumentPlugins } from "@t3tools/client-runtime/markdown-editor/document-plugins";
import {
  lineAtPosition,
  positionAtLine,
} from "@t3tools/client-runtime/markdown-editor/source-lines";
import { githubHeadingSlug } from "@t3tools/shared/markdownStreamBlocks";

import { codeBlockHighlightPlugin } from "~/components/composerCodeBlockHighlight";
import type { DiffThemeName } from "~/lib/diffRendering";

import { type EditingOptions, editingPlugins, placeCaretInView } from "./editing";
import { type CodeBlockContent, codeBlockView, tableView } from "./nodeViews";
import { type PreviewContent, sourcePreviewPlugin } from "./sourcePreviews";
import { quietCaret } from "./sourceRanges.logic";
import { createWidgetStore } from "./widgetStore";

/** Typing pauses this long before the text goes to the save queue, which waits some more. */
const SERIALIZE_DELAY_MS = 150;

const COMPOSITION_READ_MS = 50;

/** Every block of the document is in the page, so a longer one would open and take keys slowly. */
const MAX_LENGTH = 256 * 1024;

/** What the controls around the caret show. */
export interface MarkdownSelection {
  readonly link: (LinkInfo & { readonly element: Element }) | null;
  /** Where the menu of the table around the caret goes. */
  readonly tableTools: HTMLElement | null;
}

const NOTHING_SELECTED: MarkdownSelection = { link: null, tableTools: null };

export interface MarkdownEditorOptions extends EditingOptions {
  readonly host: HTMLElement;
  readonly markdown: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly resolveTheme: () => DiffThemeName;
  /** The person edited: the file should say `markdown` where it said `shown`. */
  readonly onChange: (markdown: string, shown: string) => void;
  /** This text is too long, or cannot be edited here without losing some of it. */
  readonly onUnsupported: () => void;
}

const revealKey = new PluginKey<DecorationSet>("markdownReveal");

/** Marks the block a link led to, in the way that survives ProseMirror drawing it again. */
const revealedBlock = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: revealKey,
      state: {
        init: () => DecorationSet.empty,
        apply(transaction, marked) {
          const block = transaction.getMeta(revealKey) as { from: number; to: number } | undefined;
          if (!block) return marked.map(transaction.mapping, transaction.doc);
          const attrs = { class: "markdown-revealed" };
          return DecorationSet.create(transaction.doc, [
            Decoration.node(block.from, block.to, attrs),
          ]);
        },
      },
      props: { decorations: (state) => revealKey.getState(state) },
    }),
);

/** A place in the document that stays right while pictures above it still load. */
export interface ReadingPosition {
  readonly block: number;
  readonly offset: number;
}

/** A source that only shows its preview has no box, so the preview after it stands in. */
function boxOf(block: Element): DOMRect {
  const box = block.getBoundingClientRect();
  return box.height === 0 && block.nextElementSibling
    ? block.nextElementSibling.getBoundingClientRect()
    : box;
}

const highlightedBlocks: Parameters<typeof codeBlockHighlightPlugin>[0]["collectBlocks"] = (
  doc,
) => {
  const blocks: ReturnType<typeof highlightedBlocks>[number][] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "code_block") {
      blocks.push({ node, pos, info: String(node.attrs.language) });
    } else if (node.type.name === "frontmatter") {
      blocks.push({ node, pos, info: String(node.attrs.format) });
    }
    return !node.isTextblock;
  });
  return blocks;
};

function configureKeys(ctx: Ctx) {
  // Mod+[ and Mod+] go back and forward in the app, and Mod+Shift+B toggles a panel.
  ctx.update(listItemKeymap.key, (keys) => ({
    ...keys,
    SinkListItem: { ...keys.SinkListItem, shortcuts: "Tab" },
    LiftListItem: { ...keys.LiftListItem, shortcuts: "Shift-Tab" },
  }));
  ctx.update(tableKeymap.key, (keys) => ({
    ...keys,
    NextCell: { ...keys.NextCell, shortcuts: "Tab" },
    PrevCell: { ...keys.PrevCell, shortcuts: "Shift-Tab" },
    ExitTable: { ...keys.ExitTable, shortcuts: "Mod-Enter" },
  }));
  ctx.update(blockquoteKeymap.key, (keys) => ({
    ...keys,
    WrapInBlockquote: { ...keys.WrapInBlockquote, shortcuts: "Mod-Alt-q" },
  }));
}

/**
 * A Markdown file as an editable document. The caller owns the file: it passes in what the file
 * says, and saves what `onChange` reports.
 */
export function createMarkdownEditor(options: MarkdownEditorOptions) {
  const previews = createWidgetStore<PreviewContent>();
  const codeBlocks = createWidgetStore<CodeBlockContent>();
  let ctx: Ctx | null = null;
  let view: EditorView | null = null;
  let codec: MarkdownCodec | null = null;
  let loaded: LoadedMarkdown | null = null;
  /** What the file says as far as this editor knows, and the newest text that came from outside. */
  let shown = options.markdown;
  let incoming = options.markdown;
  let edited = false;
  let loading = false;
  let destroyed = false;
  let serializing: ReturnType<typeof setTimeout> | undefined;
  /** The text of a document with its lines, because finding them takes a parse. */
  let mapped: { readonly doc: Node; readonly text: LoadedMarkdown } | null = null;

  const openLink = (href: string) => {
    const address = sanitizeLinkHref(href);
    if (address) options.onOpenLink(address);
  };

  const listeners = new Set<() => void>();
  let selection = NOTHING_SELECTED;
  const select = (next: MarkdownSelection) => {
    const [before, after] = [selection.link, next.link];
    const sameLink =
      before?.element === after?.element &&
      before?.href === after?.href &&
      before?.from === after?.from;
    if (sameLink && selection.tableTools === next.tableTools) return;
    selection = next;
    for (const listener of listeners) listener();
  };
  const linkAtCaret = (current: EditorView): MarkdownSelection["link"] => {
    const { state } = current;
    const { from, empty } = state.selection;
    const link = ctx && empty && current.hasFocus() ? findLink(state, linkSchema.type(ctx)) : null;
    if (!link) return null;
    // A caret at an edge counts only where there is no place inside, as in `[1](address)`.
    const isInside = (from > link.from && from < link.to) || link.to - link.from === 1;
    const element = current.domAtPos(link.from + 1).node.parentElement?.closest("a");
    return isInside && element ? { ...link, element } : null;
  };
  const updateSelection = (current: EditorView, typed: boolean) => {
    const table = findTable(current.state.selection.$from);
    const dom = table ? current.nodeDOM(table.pos) : null;
    select({
      // Writing a link needs no controls for it. They come once the caret goes there.
      link: typed && !selection.link ? null : linkAtCaret(current),
      tableTools:
        dom instanceof HTMLElement ? dom.querySelector<HTMLElement>("[data-table-tools]") : null,
    });
  };
  /** The link's controls stay while the focus is in the document or in them. */
  const leaveLink = (focused: EventTarget | null) => {
    const target = focused as Element | null;
    const stays =
      target?.closest?.("[data-markdown-link-controls]") != null ||
      (target !== null && view?.dom.contains(target) === true);
    if (!stays) select({ ...selection, link: null });
  };

  const flush = (leaving = false) => {
    clearTimeout(serializing);
    if (!edited || !view || !codec || !loaded) return;
    // Letters that still wait for the input method are no text yet.
    if (view.composing && !leaving) return;
    edited = false;
    const markdown = codec.save(loaded, view.state.doc);
    if (markdown === shown) return;
    const before = shown;
    shown = markdown;
    incoming = markdown;
    options.onChange(markdown, before);
  };

  const load = (markdown: string) => {
    if (!ctx || !codec) return;
    const next = markdown.length > MAX_LENGTH ? null : codec.load(markdown);
    if (!next) return options.onUnsupported();
    loading = true;
    // Undo takes back the person's own edits and leaves this change in place.
    setMarkdown(markdown, { addToHistory: false, deferWhileComposing: false })(ctx);
    loading = false;
    loaded = next;
    mapped = null;
    shown = markdown;
  };

  const receive = () => {
    if (!view || view.composing || incoming === shown) return;
    // Unsaved words win here. Saving them then asks which of the two texts to keep.
    if (edited) flush();
    else load(incoming);
  };

  const watch = $prose(
    () =>
      new Plugin({
        view: () => ({
          update(current, before) {
            if (current.state.doc !== before.doc && !loading) {
              edited = true;
              clearTimeout(serializing);
              serializing = setTimeout(() => flush(), SERIALIZE_DELAY_MS);
            }
            updateSelection(current, current.state.doc !== before.doc);
          },
        }),
        props: {
          // Copied as a whole, the text is the file's own and not the serializer's version of it.
          clipboardTextSerializer: (_slice, { state }) =>
            codec && loaded && state.selection instanceof AllSelection
              ? codec.save(loaded, state.doc)
              : "",
          handleDOMEvents: {
            blur(_view, event) {
              flush();
              leaveLink(event.relatedTarget);
              return false;
            },
            // ProseMirror reads the composed text a moment after the event.
            compositionend() {
              setTimeout(() => {
                if (destroyed) return;
                receive();
                flush();
              }, COMPOSITION_READ_MS);
              return false;
            },
          },
        },
      }),
  );

  const editor = Editor.make()
    .config((context) => {
      context.set(rootCtx, options.host);
      context.set(rootAttrsCtx, { class: "contents" });
      context.set(headingIdGenerator.key, () => "");
      context.update(editorStateOptionsCtx, (previous) => (state) => {
        codec = createMarkdownCodec(context);
        loaded = options.markdown.length > MAX_LENGTH ? null : codec.load(options.markdown);
        if (!loaded) return previous(state);
        const { doc } = loaded;
        return previous({ ...state, doc, selection: quietCaret(doc, 0) });
      });
      context.update(editorViewOptionsCtx, (previous) => ({
        ...previous,
        attributes: options.attributes,
      }));
      context.update(nodeViewCtx, (views) => [
        ...views,
        ["code_block", codeBlockView(codeBlocks)] as [string, ReturnType<typeof codeBlockView>],
        ["table", tableView] as [string, typeof tableView],
      ]);
      configureKeys(context);
    })
    .use(markdownDocumentPlugins({ math: options.math }))
    .use(watch)
    .use(revealedBlock)
    .use(editingPlugins({ ...options, onOpenLink: openLink }))
    .use(history)
    .use(clipboard)
    .use(taskCheckboxPlugin)
    .use($prose(() => sourcePreviewPlugin(previews)))
    .use(
      $prose(() =>
        codeBlockHighlightPlugin({
          resolveTheme: options.resolveTheme,
          collectBlocks: highlightedBlocks,
        }),
      ),
    );

  const created = editor.create().then(
    () => {
      if (destroyed) return;
      if (!loaded) return options.onUnsupported();
      ctx = editor.ctx;
      view = ctx.get(editorViewCtx);
      // Plugins complete the document after a transaction, and there was none yet.
      loading = true;
      view.dispatch(view.state.tr);
      loading = false;
      receive();
    },
    (error: unknown) => {
      if (destroyed) return;
      console.error("The Markdown editor could not open this file.", error);
      options.onUnsupported();
    },
  );

  /** The current text with its lines matched to the document, also while edits are unsaved. */
  const current = (): LoadedMarkdown | null => {
    if (!view || !codec || !loaded) return null;
    const { doc } = view.state;
    if (mapped?.doc === doc) return mapped.text;
    const markdown = codec.save(loaded, doc);
    const text = markdown === loaded.source ? loaded : codec.load(markdown);
    mapped = text && { doc, text };
    return text;
  };
  // Element.scrollIntoView would also scroll the app's own layout.
  const scrollTo = (top: number, place: "start" | "center") => {
    const { scroller } = options;
    const frame = scroller.getBoundingClientRect();
    scroller.scrollTop += top - frame.top - (place === "center" ? frame.height / 2 : 0);
  };

  return {
    scroller: options.scroller,
    previews,
    codeBlocks,
    /** Resolves once the document is on screen, or never will be. */
    created,
    selection: {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => selection,
    },
    /** Takes what the file says now. */
    receive(markdown: string) {
      incoming = markdown;
      receive();
    },
    /** Reports edits that still wait for a pause in typing. */
    flush: () => flush(),
    destroy() {
      flush(true);
      destroyed = true;
      view = null;
      void editor.destroy();
    },
    run(command: (ctx: Ctx, view: EditorView) => void) {
      if (ctx && view) command(ctx, view);
    },
    focus: () => view?.focus(),
    element: () => view?.dom ?? null,
    openLink,
    leaveLinkControls: leaveLink,
    /** Scrolls to a source line, counted from 1, and marks the block that shows it. */
    revealLine(line: number) {
      const text = current();
      if (!text || !view) return;
      const { doc, tr } = view.state;
      const position = Math.min(positionAtLine(text, line), doc.content.size);
      const selection = Selection.near(doc.resolve(position));
      const { $from, from, to } = selection;
      // A table row is one line, so all of it is meant and not just its first cell.
      const depth = findTable($from) ? $from.depth - 2 : $from.depth;
      const block =
        depth > 0 ? { from: $from.before(depth), to: $from.after(depth) } : { from, to };
      view.dispatch(tr.setSelection(selection).setMeta(revealKey, block));
      const element = view.nodeDOM(block.from);
      const caret = view.coordsAtPos(from);
      if (caret.bottom > caret.top) scrollTo(caret.top, "center");
      else if (element instanceof HTMLElement) scrollTo(boxOf(element).top, "center");
    },
    revealHeading(slug: string) {
      const taken = new Map<string, number>();
      let found: number | null = null;
      view?.state.doc.descendants((node, position) => {
        if (found !== null || node.type.name !== "heading") return found === null;
        const own = githubHeadingSlug(node.textContent);
        const count = taken.get(own) ?? 0;
        taken.set(own, count + 1);
        if ((count === 0 ? own : `${own}-${count}`) === slug) found = position;
        return false;
      });
      const heading = found === null ? null : view?.nodeDOM(found);
      if (heading instanceof HTMLElement) scrollTo(heading.getBoundingClientRect().top, "start");
    },
    /** The block at the top of the view, and how far it is scrolled past. */
    readingPosition(): ReadingPosition | null {
      const blocks = view?.dom.children;
      if (!blocks?.length) return null;
      const { top } = options.scroller.getBoundingClientRect();
      let block = 0;
      for (let last = blocks.length - 1; block < last;) {
        const middle = (block + last) >> 1;
        if (boxOf(blocks[middle]!).bottom > top) last = middle;
        else block = middle + 1;
      }
      return { block, offset: top - boxOf(blocks[block]!).top };
    },
    returnTo({ block, offset }: ReadingPosition) {
      const element = view?.dom.children[block];
      if (!view || !element) return;
      scrollTo(boxOf(element).top + offset, "start");
      placeCaretInView(view, options.scroller);
    },
    /** The source lines the selection covers, with the text they are lines of. */
    selectedLines(): { startLine: number; endLine: number; contents: string } | null {
      const text = current();
      if (!text || !view || view.state.selection.empty) return null;
      const { from, to } = view.state.selection;
      const last = text.doc.content.size;
      const startLine = lineAtPosition(text, Math.min(from, last));
      const endLine = lineAtPosition(text, Math.min(to, last));
      return { startLine, endLine: Math.max(startLine, endLine), contents: text.source };
    },
  };
}

export type MarkdownEditorHandle = ReturnType<typeof createMarkdownEditor>;
