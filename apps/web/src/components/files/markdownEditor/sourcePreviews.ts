import type { Node } from "@milkdown/prose/model";
import { type EditorState, Plugin, PluginKey, TextSelection } from "@milkdown/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/prose/view";

import { markdownAlertBorder } from "~/components/chat/MarkdownAlert";
import { type BlockRange, changedBlocks, redecorate } from "~/lib/changedBlocks";

import {
  alertKind,
  blockAround,
  definitionsOf,
  previewMarkdown,
  type SourceRange,
  sourceRangeAround,
  sourceRangesIn,
} from "./sourceRanges.logic";
import type { WidgetStore } from "./widgetStore";

/** What stands in the document for source text while nobody edits it. */
export interface PreviewContent {
  readonly kind: SourceRange["kind"];
  readonly source: string;
  readonly markdown: string;
  readonly block: boolean;
}

interface ActiveRange {
  readonly range: SourceRange;
  /** The source the preview shows while the text is edited: a half-typed image address loads nothing. */
  readonly shown: string;
}

interface PreviewState {
  readonly active: ActiveRange | null;
  /** The link definitions of the document, which an image anywhere can use. */
  readonly definitions: string;
  readonly decorations: DecorationSet;
}

const previewKey = new PluginKey<PreviewState>("markdownSourcePreviews");

/** The range whose source shows: the one the caret touches, or that holds the whole selection. */
const activeRange = ({ doc, selection }: EditorState): SourceRange | null =>
  selection instanceof TextSelection ? sourceRangeAround(doc, selection.from, selection.to) : null;

export function sourcePreviewPlugin(widgets: WidgetStore<PreviewContent>): Plugin<PreviewState> {
  const drawWidget = (
    position: number,
    key: string,
    content: PreviewContent,
    options: { readonly block: boolean; readonly active?: boolean; readonly enter: number },
  ) =>
    Decoration.widget(
      position,
      (view, getPos) => {
        const element = document.createElement(options.block ? "div" : "span");
        element.contentEditable = "false";
        element.className = options.block ? "markdown-preview-block" : "markdown-preview-inline";
        if (options.active) element.dataset.activePreview = "";
        const slot = element.appendChild(document.createElement(options.block ? "div" : "span"));
        slot.className = "contents";
        listenForEdit(view, element, () => (getPos() ?? 0) + options.enter);
        widgets.set(slot, content);
        return element;
      },
      {
        key,
        // A block's preview stays with it when another block comes after it.
        side: options.block ? -1 : 1,
        ignoreSelection: true,
        stopEvent: () => true,
        destroy: (element) => widgets.delete(element.firstChild as HTMLElement),
      },
    );

  const contentOf = (range: SourceRange, definitions: string, source = range.source) => {
    const markdown = previewMarkdown({ ...range, source }, definitions);
    const { kind, block } = range;
    return markdown === null ? null : { kind, block, source, markdown };
  };

  const decorate = (
    doc: Node,
    { from, to }: BlockRange,
    { active, definitions }: Pick<PreviewState, "active" | "definitions">,
  ): Decoration[] => {
    const decorations: Decoration[] = [];
    const style = (range: SourceRange, className: string, hidden: boolean) => {
      const attrs = {
        class: `${className}${hidden ? " hidden" : ""}`,
        ...(hidden ? { "data-thread-find-ignore": "" } : {}),
      };
      decorations.push(
        range.block
          ? Decoration.node(range.from - 1, range.to + 1, attrs)
          : Decoration.inline(range.from, range.to, attrs),
      );
    };
    for (const range of sourceRangesIn(doc, from, to)) {
      const isActive = active?.range.from === range.from;
      if (range.kind === "address") {
        style(range, "markdown-address", false);
        if (range.source.startsWith("<") && !isActive) {
          for (const at of [range.from, range.to - 1]) {
            decorations.push(Decoration.inline(at, at + 1, { class: "hidden" }));
          }
        }
        continue;
      }
      if (range.kind === "alert") {
        // The quote starts two positions before its marker, and a line break follows the marker.
        const quote = doc.resolve(range.from - 1).before();
        const kind = alertKind(range.source);
        decorations.push(
          Decoration.node(quote, quote + doc.nodeAt(quote)!.nodeSize, {
            "data-markdown-alert": kind,
            class: markdownAlertBorder(kind) ?? "",
          }),
          Decoration.inline(range.to, range.to + 1, { class: "hidden" }),
        );
      }
      const editsBlock = isActive && range.block;
      const content = contentOf(
        range,
        definitions,
        isActive && range.kind === "image" ? active.shown : range.source,
      );
      style(range, `markdown-source markdown-source-${range.kind}`, !isActive && content !== null);
      // Editing a formula or a tag shows its source alone, the way the words around it show theirs.
      if (!content || (isActive && !range.block && range.kind !== "image")) continue;
      const position = range.block ? range.to + 1 : range.to;
      const key = editsBlock ? `active:${range.kind}` : `${range.kind}:${content.markdown}`;
      decorations.push(
        drawWidget(position, key, content, {
          block: range.block,
          active: editsBlock,
          enter: range.block ? -1 : 0,
        }),
      );
    }
    return decorations;
  };

  return new Plugin<PreviewState>({
    key: previewKey,
    state: {
      init(_config, { doc }) {
        const state = { active: null, definitions: definitionsOf(doc) };
        const everything = { from: 0, to: doc.content.size };
        return {
          ...state,
          decorations: DecorationSet.create(doc, decorate(doc, everything, state)),
        };
      },
      apply(transaction, previous, _oldState, state) {
        const { doc } = state;
        const range = activeRange(state);
        const { active: left } = previous;
        const leftAt = left && transaction.mapping.map(left.range.from, -1);
        const stays = range !== null && range.from === leftAt;
        if (!transaction.docChanged && (stays || (!range && !left))) return previous;
        const next = {
          active: range && { range, shown: left && stays ? left.shown : range.source },
          definitions: transaction.docChanged ? definitionsOf(doc) : previous.definitions,
        };
        const places =
          next.definitions === previous.definitions
            ? [
                changedBlocks(transaction),
                stays || leftAt === null ? null : blockAround(doc, leftAt),
                stays || !range ? null : blockAround(doc, range.from),
              ]
            : [{ from: 0, to: doc.content.size }];
        let decorations = previous.decorations.map(transaction.mapping, doc);
        for (const place of places) {
          if (place) decorations = redecorate(decorations, doc, place, decorate(doc, place, next));
        }
        return { ...next, decorations };
      },
    },
    props: { decorations: (state) => previewKey.getState(state)?.decorations },
    view: () => ({
      // The block being edited keeps one preview, so it follows the source without starting over.
      update(view, before) {
        const state = previewKey.getState(view.state);
        if (!state?.active?.range.block || view.state.doc === before.doc) return;
        const content = contentOf(state.active.range, state.definitions);
        const slot = view.dom.querySelector<HTMLElement>("[data-active-preview] > *");
        if (slot && content) widgets.set(slot, content);
      },
    }),
  });
}

const isModified = (event: MouseEvent) => event.metaKey || event.ctrlKey;

/**
 * A click on a preview edits its source. With Cmd or Ctrl it does what the preview itself does:
 * open the link, enlarge the image. Controls such as a copy button always work.
 */
function listenForEdit(view: EditorView, element: HTMLElement, position: () => number) {
  let passes = false;
  // What a plain click enlarges elsewhere is the preview itself here, not a control in it.
  const isControl = (target: EventTarget | null) => {
    const clicked = target as Element | null;
    return (
      clicked?.closest?.(".cursor-zoom-in") == null &&
      clicked?.closest?.("button, summary, input, video, audio") != null
    );
  };
  element.addEventListener("mousedown", (event) => {
    if (!isControl(event.target)) event.preventDefault();
  });
  element.addEventListener(
    "click",
    (event) => {
      if (passes || event.button !== 0 || isControl(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (isModified(event)) {
        // The preview reads the modifier as "open elsewhere", so it gets a plain click.
        passes = true;
        event.target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        passes = false;
        return;
      }
      const selection = TextSelection.near(view.state.doc.resolve(position()), -1);
      view.dispatch(view.state.tr.setSelection(selection));
      view.focus();
    },
    true,
  );
}
