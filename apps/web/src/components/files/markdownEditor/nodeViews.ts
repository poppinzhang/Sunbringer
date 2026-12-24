import type { Node } from "@milkdown/prose/model";
import { TextSelection } from "@milkdown/prose/state";
import type { EditorView, NodeView, NodeViewConstructor } from "@milkdown/prose/view";

import type { WidgetStore } from "./widgetStore";

/** What the bar above a code block shows and acts on. */
export interface CodeBlockContent {
  readonly language: string;
  readonly meta: string | null;
  readonly readCode: () => string;
  readonly setLanguage: (language: string) => void;
}

/** Changes React makes in the parts it draws are none of ProseMirror's business. */
const ignoresOutside = (content: HTMLElement): Pick<NodeView, "ignoreMutation"> => ({
  ignoreMutation: (mutation) =>
    mutation.type !== "selection" && !content.contains(mutation.target as globalThis.Node),
});

/** The frame that rendered Markdown draws around code, with the code editable inside it. */
export function codeBlockView(widgets: WidgetStore<CodeBlockContent>): NodeViewConstructor {
  return (initial: Node, view: EditorView, getPos: () => number | undefined): NodeView => {
    let node = initial;
    const dom = document.createElement("div");
    dom.dir = "ltr";
    dom.className =
      "chat-markdown-codeblock my-[0.65rem] text-start overflow-hidden rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32";
    const header = dom.appendChild(document.createElement("div"));
    header.contentEditable = "false";
    header.dataset.threadFindIgnore = "";
    const pre = dom.appendChild(document.createElement("pre"));
    const code = pre.appendChild(document.createElement("code"));
    pre.spellcheck = false;
    const show = () => {
      const { language, meta } = node.attrs as { language: string; meta: string | null };
      dom.dataset.language = language;
      widgets.set(header, {
        language,
        meta,
        readCode: () => node.textContent,
        setLanguage: (next) => {
          const position = getPos();
          if (position === undefined) return;
          const tr = view.state.tr.setNodeAttribute(position, "language", next);
          // Markdown has no place for the rest of the line without a language.
          if (!next) tr.setNodeAttribute(position, "meta", null);
          const end = position + 1 + node.content.size;
          view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end)));
          view.focus();
        },
      });
    };
    show();
    return {
      dom,
      contentDOM: code,
      update(next) {
        if (next.type !== node.type) return false;
        const changed = !next.sameMarkup(node);
        node = next;
        if (changed) show();
        return true;
      },
      stopEvent: (event) => header.contains(event.target as globalThis.Node),
      destroy: () => widgets.delete(header),
      ...ignoresOutside(code),
    };
  };
}

/** A wide table scrolls by itself, below a place for the menu that changes it. */
export const tableView: NodeViewConstructor = (): NodeView => {
  const dom = document.createElement("div");
  dom.className = "chat-markdown-table-container relative";
  const tools = dom.appendChild(document.createElement("div"));
  tools.contentEditable = "false";
  tools.dataset.tableTools = "";
  tools.dataset.threadFindIgnore = "";
  tools.className = "absolute end-0 bottom-full z-10";
  const scroller = dom.appendChild(document.createElement("div"));
  scroller.className = "w-full max-w-full overflow-x-auto";
  const body = scroller
    .appendChild(document.createElement("table"))
    .appendChild(document.createElement("tbody"));
  return {
    dom,
    contentDOM: body,
    stopEvent: (event) => tools.contains(event.target as globalThis.Node),
    ...ignoresOutside(body),
  };
};
